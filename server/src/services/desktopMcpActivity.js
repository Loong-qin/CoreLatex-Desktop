import { randomUUID } from 'node:crypto';
import { HttpError } from '../util.js';
import { buildToolDisplay, sanitizeToolText } from './agent/toolDisplay.js';

const text = (value, limit) => typeof value === 'string' && value.length <= limit &&
  value.trim().length > 0 && value.isWellFormed() && !value.includes('\0');

// Project a tool's public status from the same display rules as CoreAgent.
// Pass only the metadata needed for the label. Tool input, text, commands,
// images, answers and errors must never become part of the polled state.
const titles = {
  get_editor_context: '获取编辑器选区', edit_selection: '修改选区', edit_draft: '修改草稿',
  inspect_file: '检查文件', import_asset: '导入附件', finish_task: '结束任务',
};
function toolState(name, status, result = {}) {
  if (name === 'import_asset_chunk') name = 'import_asset';
  if (name === 'import_asset' && (result.uploadId || result.received)) status = 'running';
  if (result.status && result.status !== 'succeeded' && ['compile_and_preview', 'install_tex_packages'].includes(name))
    status = 'failed';
  const { path, file, scope, staged, changed, applied, fileReview, merged, count } = result;
  const native = name === 'edit_selection' || name === 'edit_draft' ? 'edit_file'
    : name === 'import_asset' ? 'copy_to_project' : name;
  const { title, summary } = buildToolDisplay(native, {}, { path, file, scope, staged, changed, applied, fileReview, merged }, {
    status: { running: 'start', failed: 'error', succeeded: 'end' }[status],
    images: name === 'view_image' ? [{}] : [],
    meta: {
      read: { start: result.startLine, end: result.endLine },
      fileSearch: result.matchLines && { matchLines: result.matchLines, matchedLines: result.matchedLines },
      files: name === 'list_files' ? result.files : undefined,
    },
  });
  const detail = status === 'succeeded' && (
    name === 'read_project_memory' ? `已读取 ${count} 条项目记忆` :
    name === 'inspect_file' ? (result.exists ? '已核对文件信息' : '文件不存在') :
    name === 'get_editor_context' ? '已获取编辑器上下文' :
    name === 'web_search' ? '已完成检索' : '');
  return { name, title: titles[name] || title, status, summary: detail || summary,
    ...(path && { path: sanitizeToolText(path, 500) }) };
}

// The desktop can track and stop a single task without rotating a grant.
// Retain a bounded, in-memory completion list for short tasks between polls.
export function desktopMcpActivity() {
  const tasks = new Map();
  let recent = [];
  function clear(task, result) {
    if (tasks.get(task.taskId) !== task) return;
    tasks.delete(task.taskId);
    task.finish?.();
    if (!result) return;
    const { grant, projectId, taskId, intent, goal } = task;
    const record = { taskId, scope: grant.scope, intent, goal, state: result.state,
      summary: sanitizeToolText(result.summary, 8000), endedAt: Date.now(),
      ...(result.proposal && { proposalId: result.proposal.id,
        proposalFiles: result.proposal.files.map(file => ({ id: file.proposalId ?? result.proposal.id, path: file.path })) }) };
    recent.unshift({ grant, projectId, record });
    let count = 0;
    recent = recent.filter(item => item.projectId !== projectId || ++count <= 5).slice(0, 100);
  }
  function bind(grant) {
    grant.startActivity = ({ project, taskId, intent, goal }, cancel) => {
      const task = { grant, taskId, projectId: project.id, intent, goal: sanitizeToolText(goal, 500),
        summary: '', pendingFiles: 0, cancel };
      tasks.set(taskId, task);
      return {
        tool(name, status, pendingFiles, result) {
          if (name === 'report_progress') return;
          task.pendingFiles = pendingFiles;
          task.tool = toolState(name, status, result);
        },
        end: result => clear(task, result),
      };
    };
    function get(project, taskId) {
      const current = grant.current(project);
      const task = tasks.get(taskId);
      if (!grant.extended || !grant.locks.has(taskId) || task?.grant !== grant || task.projectId !== current.id) {
        throw new HttpError(403, '当前授权无法访问此任务。');
      }
      return task;
    }
    grant.reportProgress = (project, taskId, summary) => {
      if (!text(summary, 1000)) throw new HttpError(400, '请输入简短的进度说明。');
      get(project, taskId).summary = sanitizeToolText(summary.trim(), 1000);
      return { ok: true };
    };
    grant.askUser = async (project, taskId, { question, options = [] }, signal) => {
      signal.throwIfAborted();
      if (!text(question, 8000) || !Array.isArray(options) || options.length > 10 ||
          !options.every(value => text(value, 8000))) throw new HttpError(400, '问题或选项无效。');
      const task = get(project, taskId);
      if (task.prompt) throw new HttpError(409, '当前任务已有问题等待回答。');
      task.prompt = { questionId: randomUUID(), question: question.trim(), options };
      return new Promise((resolve, reject) => {
        const abort = () => task.finish?.();
        task.finish = answer => {
          signal.removeEventListener('abort', abort);
          delete task.finish;
          delete task.prompt;
          if (answer === undefined) reject(new HttpError(409, '问题已取消。'));
          else resolve({ answer });
        };
        signal.addEventListener('abort', abort, { once: true });
      });
    };
  }
  return {
    bind,
    revoke(grant) {
      for (const task of tasks.values()) if (task.grant === grant) clear(task);
      recent = recent.filter(item => item.grant !== grant);
    },
    list(projectId) {
      return [...tasks.values()].filter(task => task.projectId === projectId)
        .map(({ taskId, grant, intent, goal, summary, prompt, tool, pendingFiles }) =>
          ({ taskId, scope: grant.scope, intent, goal, summary, prompt, tool, pendingFiles, canCancel: true }));
    },
    recent(projectId) {
      return recent.filter(item => item.projectId === projectId).map(item => item.record);
    },
    cancel(project, { taskId }) {
      const task = tasks.get(taskId);
      if (task?.projectId !== project.id || !task.grant.locks.has(taskId))
        throw new HttpError(409, '该任务已结束或不属于此项目。');
      task.grant.current(project);
      task.cancel();
    },
    answer(project, { taskId, questionId, answer }) {
      const task = tasks.get(taskId);
      if (!task?.prompt || task.projectId !== project.id || task.prompt.questionId !== questionId ||
          !task.grant.locks.has(taskId)) throw new HttpError(409, '该问题已结束或不属于此项目。');
      if (!text(answer, 8000)) throw new HttpError(400, '请输入 1 至 8000 字的回答。');
      task.grant.current(project);
      task.finish(answer.trim());
    },
  };
}
