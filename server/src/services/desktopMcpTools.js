// Only named desktop tools can cross the pipe. Keep the task's file reads,
// staged files and compile cache shared with CoreAgent's own implementations.
import fs from 'node:fs';
import path from 'node:path';
import { assetFormats, validateToolArguments, usesExtendedArguments } from '../../mcp/corelatex-mcp.mjs';
import { allowedProjectTools } from './desktopMcpProjects.js';
import { getDb } from '../db.js';
import { SKILLS_DIR } from '../config.js';
import { HttpError } from '../util.js';
import { executeTool, rememberWorkspaceReads, expireWorkspaceReads } from './agent/tools.js';
import { coordinatorToolAvailable, EDIT_TOOLS } from './agent/turnGate.js';
import { assessExecutionClaims } from './agent/executionEvidence.js';
import { createFileEvidence, fileEvidence, recordWorkspaceChange } from './agent/fileEvidence.js';
import { sanitizeToolText } from './agent/toolDisplay.js';
import { listSkills, skillFileList } from './agent/skills.js';
import { collaborationPolicy } from './agent/orchestrationPolicy.js';
import { isManuscriptTask } from './agent/manuscriptScope.js';
import { scriptsAllowed } from './desktopToolchain.js';
import { sourceTarget } from './externalFiles.js';
import { reviewRoundChanges } from './agent/reviewDraft.js';
import { verifyMcpFiles } from './desktopMcpProposals.js';
import { runMcpCollaboration } from './desktopMcpCollaboration.js';

const basic = new Set(['connect_task', 'get_task_context', 'list_files', 'read_file', 'edit_draft',
  'compile_and_preview', 'inspect_runtime_resources', 'search_tex_packages', 'install_tex_packages',
  'finish_task', 'task_status', 'discard_task']);
const extra = new Set(['read_workspace', 'view_image', 'get_document_context', 'read_skill', 'read_project_memory',
  'get_editor_context', 'edit_selection', 'inspect_file',
  'web_search', 'web_fetch', 'write_file', 'edit_file', 'delete_file', 'copy_to_project', 'import_asset', 'save_project_memory',
  'install_python_packages', 'install_tex_runtime', 'run_in_workspace', 'run_skill_script',
  'plan_task_graph', 'run_agent_graph', 'report_progress', 'ask_user', 'run_parallel_edits']);
const writes = new Set([...EDIT_TOOLS, 'edit_draft', 'edit_selection', 'import_asset', 'install_tex_packages', 'install_python_packages',
  'install_tex_runtime', 'run_in_workspace', 'run_skill_script', 'save_project_memory']);
const scripts = new Set(['run_in_workspace', 'run_skill_script']);
const graphs = new Set(['plan_task_graph', 'run_agent_graph']);

export function mcpSettings(user, extended) {
  if (!extended) return { config: {}, skills: [] };
  const row = getDb().prepare('SELECT agent_config FROM settings WHERE user_id=?').get(user.id);
  let raw;
  try { raw = JSON.parse(row?.agent_config || '{}') || {}; } catch { raw = { allowWebAccess: false }; }
  const policy = collaborationPolicy(raw);
  // Never export provider credentials, user secrets, or unrecognized settings.
  return {
    config: { allowWebAccess: raw.allowWebAccess !== false, allowRunScripts: scriptsAllowed(raw),
      confirmBeforeApply: raw.confirmBeforeApply === true, collaborationTier: policy.tier,
      maxModelConcurrency: policy.maxConcurrency, orchestrationBudgetUsd: policy.budgetUsd },
    skills: listSkills(user.id).filter(s => s.enabled).map(({ name, description }) => ({ name, description })),
  };
}

export function permissions(task, config) {
  const mode = task.intent, extended = !!task.extended;
  const policy = collaborationPolicy(config);
  const tools = [...basic, ...(extended ? extra : [])].filter(name =>
    (mode === 'repair' || !writes.has(name)) && (policy.enabled || !graphs.has(name)) &&
    coordinatorToolAvailable(name, config, policy));
  tools.push(...allowedProjectTools(task));
  return { mode, extended, manageProjects: !!task.manageProjects, scripts: tools.includes('run_in_workspace'), web: tools.includes('web_search'),
    collaboration: extended ? policy.tier : 'off', tools, ...(task.contextPaging && { contextPaging: true }),
    ...(extended && { filePaging: true }), ...(tools.includes('import_asset') && { assetFormats }) };
}

export function authorizeTool(task, name, args, ErrorType) {
  const project = task.mcpAccess();
  if (!basic.has(name) && !extra.has(name)) throw new ErrorType('UNKNOWN_TOOL', '未开放该操作。');
  if (writes.has(name) && task.intent !== 'repair') throw new ErrorType('READ_ONLY', '只读任务不能修改草稿、工作区、记忆或安装依赖。');
  // Load the same schema as the standalone client, including nested objects.
  // The pipe is also reachable by other clients, so validate again here.
  if (!task.extended && (extra.has(name) || usesExtendedArguments(name, args)))
    throw new ErrorType('EXTENDED_REQUIRED', '请在桌面版 MCP 授权中启用「完整工具」。');
  if (!task.permissions.tools.includes(name))
    throw new ErrorType('TOOL_DISABLED', '此操作受当前智能体设置限制，请核对脚本、确认模式、联网或协作设置。');
  // Local paths stay in the plugin. The importer validates its two private
  // wire formats instead of accepting the public tool's localPath here.
  const message = name === 'import_asset' ? null : validateToolArguments(name, args);
  if (message) throw new ErrorType('INVALID_ARGUMENTS', message);
  return project;
}

export function taskState(project, goal) {
  const answers = [];
  return { db: getDb(), workspaceDir: path.join(project, '_workspace'),
    manuscriptTask: () => isManuscriptTask(goal) || answers.some(({ answer }) => isManuscriptTask(answer)),
    reads: new Map(), fileReads: new Map(), fileObservations: new Map(), readEvidence: new Map(),
    workspaceReadVersions: new Map(), shortenedReadPaths: new Set(), readShortenVersion: new Map(),
    evidence: createFileEvidence(), version: 0, answers, vision: true };
}

function checkNarration(task, text, ErrorType) {
  const evidence = { ...fileEvidence(task.evidence, task), changedPaths: reviewRoundChanges(task).paths,
    compileSucceeded: task.compile?.ok === true };
  if (assessExecutionClaims(text, evidence).issues.length) {
    throw new ErrorType('UNVERIFIED_CLAIM', '描述与本任务的操作记录不符。请核对已读取的文件、暂存状态和实际验证结果后再说明。');
  }
}

export function invalidateDraft(task) {
  task.version++;
  task.compilationCache.invalidate();
  task.compile = null;
  task.resolved.clear();
}

function requireDirectory(root) {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new HttpError(403, '不能访问链接目录。');
  return !!stat;
}
function checkPath(task, relative) {
  if (typeof relative !== 'string' || relative.trim() !== relative ||
      /[\\:*?"<>|\x00-\x1f]/.test(relative) || relative.split('/').some(p =>
        !p || p.startsWith('.') || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)))
    throw new HttpError(400, '请使用列表中项目内的规范相对路径。');
  requireDirectory(task.projectDir);
  if (relative.startsWith('_workspace/')) {
    if (requireDirectory(task.workspaceDir)) sourceTarget(task.workspaceDir, relative.slice(11));
  } else sourceTarget(task.projectDir, relative);
}
function checkTargets(task, name, args) {
  if (args.path != null) checkPath(task, args.path);
  if (name === 'copy_to_project') {
    checkPath(task, args.targetPath);
    const from = args.workspacePath.replace(/^_workspace\//, '');
    checkPath(task, '_workspace/' + from);
    args.workspacePath = from;
  }
  if (name === 'read_workspace' || name === 'run_in_workspace') {
    requireDirectory(task.projectDir);
    requireDirectory(task.workspaceDir);
  }
  if (name === 'run_parallel_edits') {
    for (const branch of args.tasks) for (const scope of branch.scope) checkPath(task, scope.path);
  }
  if (name === 'read_skill' || name === 'run_skill_script') {
    const skill = args.skill ?? args.name;
    if (!task.skills.some(item => item.name === skill)) throw new HttpError(403, '技能不存在或已停用。');
    const root = path.join(SKILLS_DIR, String(task.user.id), skill);
    sourceTarget(root, name === 'read_skill' ? 'SKILL.md' : args.script);
    if (name === 'read_skill' && args.file) {
      for (const part of args.file.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 40)) {
        const sibling = part.match(/^\.\.\/([^/]+)\/(.+)$/);
        const target = sibling?.[1] ?? skill, rel = sibling?.[2] ?? part;
        if (!task.skills.some(item => item.name === target)) throw new HttpError(403, '关联技能不存在或已停用。');
        const dir = path.join(SKILLS_DIR, String(task.user.id), target);
        requireDirectory(dir);
        if (!rel.endsWith('/')) sourceTarget(dir, rel);
        else for (const file of skillFileList(task.user.id, target)) {
          if (file.startsWith(rel)) sourceTarget(dir, file);
        }
      }
    }
  }
}

function readArgs({ startLine, endLine, ...input }) {
  if (startLine === undefined && endLine === undefined) return input;
  if (input.offset != null || input.limit != null || input.find != null || endLine < (startLine ?? 1))
    throw new HttpError(400, '行范围无效，请只选一种分页方式。');
  input.offset = startLine ?? 1;
  if (endLine !== undefined) input.limit = endLine - input.offset + 1;
  return input;
}

async function readText(task, args) {
  checkPath(task, args.path);
  const presentation = {};
  // Never count an undelivered excerpt as an observed file version.
  const ctx = { ...task, presentation };
  const keys = ['reads', 'fileReads', 'fileObservations', 'readEvidence', 'shortenedReadPaths'];
  for (const key of keys) ctx[key] = task[key] instanceof Set ? new Set(task[key]) : new Map(task[key]);
  const output = await executeTool('read_file', readArgs(args), ctx);
  if (output?.error) return output;
  const info = presentation.read;
  const { text, ...metadata } = typeof output === 'string' ? {} : output;
  const result = { ...metadata, path: args.path, content: info?.content ?? text ?? '',
    version: info?.contentHash ?? metadata.contentHash, startLine: info?.start, endLine: info?.end,
    totalLines: info?.totalLines ?? metadata.totalLines, staged: info?.staged ?? metadata.staged,
    view: info?.view ?? metadata.view, purpose: info?.purpose ?? args.purpose ?? 'context',
    nextOffset: info && info.end < info.totalLines ? info.end + 1 : null };
  if (Buffer.byteLength(JSON.stringify(result)) > 7 * 1024 * 1024)
    return { code: 'RESPONSE_TOO_LARGE', error: '读取范围过大，任务仍在。请使用 read_file 的 offset、limit 分段读取。' };
  for (const key of keys) task[key] = ctx[key];
  return result;
}

function checkOutput(out, ErrorType) {
  if (!out?.error) return;
  // A failed script returns its actual diagnostic separately from the exit
  // code. Preserve it for the caller, never in the desktop status feed.
  const message = [out.error, out.stderr, out.stdout].filter(Boolean).join('\n');
  throw new ErrorType(out.code || 'TOOL_FAILED', sanitizeToolText(message
    .replace(/[a-z]:[\\/][^\r\n]*/gi, '[本机路径]'), 4000));
}

export async function runDesktopTool(task, name, input, grant, ErrorType) {
  const { project, taskId, signal } = task;
  const args = { ...input };
  if (name === 'report_progress' || name === 'plan_task_graph') checkNarration(task, args.summary, ErrorType);
  if (name === 'report_progress') return { result: grant.reportProgress(project, taskId, args.summary) };
  if (name === 'ask_user') {
    checkNarration(task, args.question, ErrorType);
    const reply = await grant.askUser(project, taskId, args, signal);
    // A style or memory change while waiting must not consume the author's answer.
    signal.throwIfAborted();
    grant.current(project);
    task.answers.push({ question: args.question, answer: reply.answer });
    task.version++;
    task.graph = null;
    task.mcpAccess();
    return { result: reply };
  }
  if (name === 'get_document_context' || name === 'read_file') {
    const doc = name === 'get_document_context';
    const file = doc ? grant.currentFile(project) : args.path;
    if (!file) return { result: { file: null, content: '' } };
    const read = await readText(task, doc ? { path: file } : args);
    checkOutput(read, ErrorType);
    task.evidence.readPaths.add(file);
    return { result: doc ? { ...read, file } : read };
  }
  checkTargets(task, name, args);
  const presentation = {};
  const ctx = { ...task, presentation };
  // Snapshot our own synchronous memory mutation before yielding. Refreshing
  // after await/notify would also acknowledge unrelated author changes that
  // the caller has never seen, including settings that enable new tools.
  if (name === 'save_project_memory') ctx.onMemoryUpdated = task.updateContext;
  // These two tools run exclusively in the existing Windows isolation broker.
  // The native setting can veto them even with an extended MCP authorization.
  if (scripts.has(name)) ctx.agentConfig = task.settings;
  const stage = EDIT_TOOLS.has(name);
  const draftFields = ['changesetBuffer', 'reads', 'fileReads', 'fileObservations', 'readEvidence', 'workspaceReadVersions'];
  if (stage) {
    // A failed preflight or cross-file conflict must not leave a partial draft
    // or new read permissions behind in the live session.
    for (const key of draftFields) ctx[key] = structuredClone(task[key]);
  }
  const out = graphs.has(name) || name === 'run_parallel_edits'
    ? await runMcpCollaboration(task, ctx, name, args, grant)
    : await executeTool(name, args, ctx);
  if (scripts.has(name)) {
    const receipt = presentation.workspaceCompileEvidence;
    if (receipt?.path && receipt.status === 'succeeded') task.evidence.workspaceCompiledPaths.set(receipt.path, receipt.sourceHash);
    else task.evidence.workspaceCompiledPaths.clear();
  }
  checkOutput(out, ErrorType);
  // These writes take effect immediately, even if the task is then cancelled
  // or a context change prevents returning this result to the client.
  if (name === 'save_project_memory') grant.notify(project, 'memoryRevision');
  if ((out.scope === 'workspace' && out.changed) || (name === 'run_in_workspace' && args.command))
    grant.notify(project, 'workspaceRevision');
  signal.throwIfAborted();
  if (name === 'save_project_memory') grant.current(project);
  else task.mcpAccess();
  if (stage) {
    if (out.scope !== 'workspace') verifyMcpFiles(project, ctx.changesetBuffer, task);
    for (const key of draftFields) task[key] = ctx[key];
    if (out.changed && out.scope !== 'workspace') invalidateDraft(task);
  }
  if (name === 'read_workspace') rememberWorkspaceReads(task, presentation.workspaceReadVersions);
  if (name === 'view_image') task.evidence.readPaths.add(args.path);
  if (stage) recordWorkspaceChange(task.evidence, out);
  if (out.scope === 'workspace' || name === 'run_in_workspace') expireWorkspaceReads(task);
  if (name.startsWith('install_')) {
    invalidateDraft(task);
    if (name === 'install_tex_packages') task.installed.push(...(out.installed ?? []));
  }
  const { images, ...result } = typeof out === 'string' ? { text: out } : out;
  if (name === 'save_project_memory') result.contextVersion = task.contextVersion;
  if (stage && out.scope === 'project') result.pendingFiles = task.changesetBuffer.length;
  if (stage && out.path && name !== 'delete_file' && !presentation.edit?.binary) {
    // The effective text still has a version when an edit restores the
    // original and removes its draft, or writes directly to the workspace.
    result.version = task.reads.get(out.path);
  }
  return { result, ...(images && { images }) };
}
