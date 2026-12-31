import { recordAiUsage } from '../quotas.js';
import { reviewRoundChanges } from './agent/reviewDraft.js';
import { HttpError } from '../util.js';
import { getActiveStylePresets } from './stylePresets.js';
import { activeStylePrompt } from './agent/manuscriptStyle.js';
import { buildProjectMemoryPrompt } from './agent/projectMemory.js';
import { collaborationPolicy } from './agent/orchestrationPolicy.js';
import { createOrchestrator } from './agent/orchestrator.js';
import { createOrchestrationRuntime } from './agent/orchestrationRuntime.js';
import { createSpecialistRunner } from './agent/specialistRunner.js';
import { renderWorkerReports } from './agent/collaborationReports.js';
import { createRedactor } from './agent/runState.js';
import { parseModelSettings, resolveModelConfig } from './agent/models.js';
import { fileHash, readCovers } from './agent/fileState.js';
import { letterScopeError, manuscriptScopeError } from './agent/manuscriptScope.js';
import {
  createEditorDraft, createParallelEditSession, mergeParallelEdits, validateEditorTool,
} from './agent/parallelEdits.js';

// External clients can supply the work of their own editors without using
// desktop model credits. Validate against the exact same frozen line ranges.
function parallel(ctx, branches) {
  const blocked = manuscriptScopeError('run_parallel_edits', { tasks: branches }, ctx);
  if (blocked) return blocked;
  const revision = ctx.version;
  const session = createParallelEditSession({ tasks: branches, ctx, revision });
  for (const file of session.files) {
    const letter = letterScopeError(file.draft);
    if (letter) return letter;
    if (!readCovers(ctx, file.path, file.draft)) return { error: '请先完整读取当前待编辑文本：' + file.path };
  }
  if (!branches.some(t => t.edits)) return { planned: true, merged: false, tasks: session.tasks };
  const changedPaths = new Set();
  const results = branches.map(({ id, edits }) => {
    const proposedChanges = createEditorDraft(session, id);
    for (const edit of edits) {
      const { after } = validateEditorTool({ session, taskId: id, changesetBuffer: proposedChanges, toolName: 'edit_file', input: edit });
      const entry = proposedChanges.find(f => f.path === edit.path);
      entry.after = after;
      changedPaths.add(edit.path);
    }
    return { id, proposedChanges };
  });
  const merged = mergeParallelEdits({ session, results, ctx, revision });
  for (const file of changedPaths) {
    const content = merged.find(f => f.path === file)?.after ?? session.files.find(f => f.path === file).disk;
    const outside = manuscriptScopeError('write_file', { path: file, content }, ctx);
    if (outside) return outside;
    ctx.reads.delete(file);
    ctx.fileReads.delete('effective:' + file);
    ctx.readEvidence.delete(file);
  }
  const changed = JSON.stringify(merged) !== JSON.stringify(ctx.changesetBuffer);
  ctx.changesetBuffer = merged;
  return { scope: 'project', applied: false, staged: changed, changed, merged: true, changedPaths: [...changedPaths] };
}

function createGraph(task, settings, grant) {
  const { db, user, project, signal, agentConfig } = task;
  const policy = collaborationPolicy(agentConfig);
  const previous = task.requestRuntime?.snapshot();
  if (previous && (previous.budget.limitUsd !== policy.budgetUsd || previous.modelPool.limit !== policy.maxConcurrency)) {
    if (previous.requests.length) throw new HttpError(409, '协作预算或并发设置已变化，请结束本任务后再启动新的协作。');
    task.requestRuntime = null;
  }
  const redactor = createRedactor(parseModelSettings(settings).providers.map(p => p.apiKey));
  const requestRuntime = task.requestRuntime ??= createOrchestrationRuntime({
    ...policy,
    onRequestSettled({ entry }) {
      recordAiUsage({ db, userId: user.id, projectId: project.id, chatId: null, entry });
    },
  });
  const state = {
    // Only the author's replies extend the goal. The external agent's
    // questions are reference data, just as in a native CoreAgent run.
    collaborationUserRequest: task.goal + task.answers.map(({ answer }) => '\n\n用户回答：' + answer).join(''),
    questionAnswers: task.answers,
    get collaborationRevision() { return task.version; },
    get changedPaths() { return reviewRoundChanges(task).paths; },
    goalVersion: task.answers.length, allToolCalls: [], activeSpecialists: new Set(),
    specialistEventsOpen: false, activity: text => grant.reportProgress(project, task.taskId, redactor.redactText(text)),
  };
  const orchestrator = createOrchestrator({
    policy: { ...policy, allowWebAccess: agentConfig.allowWebAccess }, requestRuntime, signal,
    task: redactor.redactText(task.goal), redact: redactor.redactText,
    onChange: graph => { state.validationGraph = graph; },
  });
  const ensureWriteAccess = () => {
    try { signal.throwIfAborted(); task.mcpAccess(); return true; } catch { return false; }
  };
  // The runner only sees the CoreAgent subset. Never give a model the
  // desktop grant, its client connection or any author decision endpoint.
  const ctx = { project, user, db, projectDir: task.projectDir, workspaceDir: task.workspaceDir,
    signal, agentConfig, vision: true, compilationCache: task.compilationCache, mcpAccess: task.mcpAccess,
    get changesetBuffer() { return task.changesetBuffer; }, get reads() { return task.reads; },
    get readEvidence() { return task.readEvidence; }, manuscriptTask: task.manuscriptTask };
  const modelConfig = {};
  const { collaboration } = createSpecialistRunner({
    state, ctx, db, user, project, settings, agentConfig, confirmBeforeApply: true,
    orchestrationPolicy: policy, orchestrator, requestRuntime, modelConfig, compressed: { messages: [] },
    projectMemoryPrompt: buildProjectMemoryPrompt(db, project.id),
    stylePrompt: activeStylePrompt(getActiveStylePresets(user.id, db)),
    currentFile: grant.currentFile(project), redactor, ensureWriteAccess, emit() {}, signal,
  });
  return {
    configuration: fileHash(JSON.stringify(settings)),
    plan: input => redactor.publicValue(orchestrator.plan(input)),
    async execute(input) {
      // Planning is local. Resolve a provider only on actual model dispatch.
      if (this.workers) Object.assign(modelConfig, resolveModelConfig(settings));
      const result = await collaboration.execute(input);
      return redactor.publicValue(JSON.parse(renderWorkerReports(result)));
    },
  };
}

export async function runMcpCollaboration(task, ctx, name, args, grant) {
  if (name === 'run_parallel_edits') {
    try { return parallel(ctx, args.tasks); }
    catch (err) { throw new HttpError(409, err.code ? err.message : '并行范围或草稿已变化，请重新核对。'); }
  }
  const settings = task.db.prepare('SELECT * FROM settings WHERE user_id=?').get(task.user.id);
  if (name === 'plan_task_graph') {
    const graph = createGraph(task, settings, grant);
    const result = graph.plan(args);
    if (!result.error) {
      graph.workers = !!(args.tasks?.length || args.agents?.length);
      task.graph = graph;
    }
    return result;
  }
  if (!task.graph || task.graph.configuration !== fileHash(JSON.stringify(settings)))
    return { error: '请先按当前设置使用 plan_task_graph 明确分工。' };
  return task.graph.execute(args);
}
