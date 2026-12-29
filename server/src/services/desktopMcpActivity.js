import { randomUUID } from 'node:crypto';
import { HttpError } from '../util.js';

const text = (value, limit) => typeof value === 'string' && value.length <= limit &&
  value.trim().length > 0 && value.isWellFormed() && !value.includes('\0');

// Keep only the latest progress and one pending question per live task.
// Answers go directly to its connection, never into the polled state or DB.
export function desktopMcpActivity() {
  const tasks = new Map();
  function clear(task) {
    tasks.delete(task.taskId);
    task.finish?.();
  }
  function bind(grant) {
    function get(project, taskId) {
      const current = grant.current(project);
      const task = tasks.get(taskId);
      if (!grant.extended || !grant.locks.has(taskId) ||
          (task && (task.grant !== grant || task.projectId !== current.id))) {
        throw new HttpError(403, '当前授权无法访问此任务。');
      }
      if (task) return task;
      const entry = { grant, taskId, projectId: current.id, summary: '' };
      tasks.set(taskId, entry);
      return entry;
    }
    grant.reportProgress = (project, taskId, summary) => {
      if (!text(summary, 1000)) throw new HttpError(400, '请输入简短的进度说明。');
      get(project, taskId).summary = summary.trim();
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
        const abort = () => clear(task);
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
    grant.clearActivity = (project, taskId) => {
      const task = tasks.get(taskId);
      if (task?.grant === grant && task.projectId === project.id) clear(task);
    };
  }
  return {
    bind,
    revoke(grant) {
      for (const task of tasks.values()) if (task.grant === grant) clear(task);
    },
    list(projectId) {
      return [...tasks.values()].filter(task => task.projectId === projectId && (task.summary || task.prompt))
        .map(({ taskId, grant, summary, prompt }) => ({ taskId, scope: grant.scope, summary, prompt }));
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
