import { computed, ref, shallowRef } from 'vue';
import { api } from '../api.js';
import { notifyAgentCompletion, notifyAgentQuestion } from './agentCompletionSound.js';

function readGrant({ enabled, mode, active, extended = false, manageProjects = false }) {
  if (typeof enabled !== 'boolean' || typeof active !== 'boolean' || typeof extended !== 'boolean' ||
      typeof manageProjects !== 'boolean' || (enabled && !['read', 'repair'].includes(mode))) {
    throw new Error('无法确认 MCP 授权状态。');
  }
  return { enabled, mode: enabled ? mode : null, active, extended: enabled && extended, manageProjects: enabled && manageProjects };
}

// Whitelist the status fields. An authorization response may also carry a
// private client configuration that must never enter the workspace.
export function readMcpStatus(result) {
  const { revision, workspaceRevision = 0, memoryRevision = 0, follow, activities = [], recentTasks = [] } = result;
  if (![revision, workspaceRevision, memoryRevision].every(Number.isSafeInteger) ||
      !Array.isArray(activities) || !Array.isArray(recentTasks)) throw new Error('无法确认 MCP 任务状态。');
  const lockedProjects = follow?.lockedProjects ?? [];
  if (!Array.isArray(lockedProjects) || lockedProjects.some(name => typeof name !== 'string')) {
    throw new Error('无法确认 MCP 任务锁定的项目。');
  }
  return {
    revision, workspaceRevision, memoryRevision, activities, recentTasks,
    project: readGrant(result),
    follow: follow ? { ...readGrant(follow), lockedProjects } : null,
  };
}

export function mcpTaskLabel(task) {
  if (task.prompt) return '待回答';
  if (task.tool?.status === 'running') return task.tool.title;
  if (task.tool?.status === 'failed') return task.tool.title + '失败';
  return task.summary || task.goal || task.tool?.title || '执行中';
}

export const mcpResultLabels = {
  completed: '已完成', diagnosed: '已诊断，编译未通过', review_ready: '已提交审阅',
  cancelled: '已停止', discarded: '已放弃', disconnected: '连接已断开',
};

// The first read restores state silently. A disappearing task is not
// evidence of success: the client may have disconnected or been revoked.
function notifyChanges(projectId, previous, next, onResult) {
  for (const { taskId, prompt } of next.activities) {
    if (!prompt || previous.activities.some(task => task.prompt?.questionId === prompt.questionId)) continue;
    void notifyAgentQuestion({ projectId, runId: 'mcp-' + taskId, questionId: prompt.questionId, live: true });
  }
  for (const { taskId, state } of next.recentTasks) {
    if (previous.recentTasks.some(task => task.taskId === taskId)) continue;
    if (state === 'completed' || state === 'diagnosed') onResult?.();
    if (state === 'completed' || state === 'review_ready') {
      void notifyAgentCompletion({ projectId, runId: 'mcp-' + taskId, state: 'completed', live: true });
    }
  }
}

// One observer per open project, including restored tabs with no mounted
// editor. Only the dialog can initiate writes. A write supersedes any
// outstanding read and is never retried, even when its outcome is unclear.
export function createDesktopMcpProject(store, { agent, onResult } = {}) {
  const { projectId, projectVersion } = store;
  const endpoint = `/api/projects/${encodeURIComponent(projectId)}/desktop-mcp`;
  const controller = new AbortController();
  const options = { signal: controller.signal, cache: 'no-store' };
  const current = () => !controller.signal.aborted && store.isCurrentProject(projectId, projectVersion);
  const status = shallowRef(null);
  const enabled = computed(() => status.value?.follow?.enabled || status.value?.project.enabled);
  const activities = computed(() => status.value?.activities || []);
  const waiting = computed(() => activities.value.some(task => task.prompt));
  const busy = ref('');
  const syncError = ref('');
  let timer, reviewedRevision, loadedMemoryRevision;
  let loadingMemories = false;
  let request = 0;

  // Coalesce consecutive writes. The agent store shares this list with the
  // memory drawer, so a slower old response must not replace a newer one.
  async function refreshMemories() {
    const revision = status.value.memoryRevision;
    if (loadingMemories || loadedMemoryRevision === revision || agent?.projectId !== projectId) return;
    loadingMemories = true;
    try {
      await agent.loadMemories(projectId);
      loadedMemoryRevision = revision;
    } catch { /* Retry on the next successful poll. */ }
    finally {
      loadingMemories = false;
      if (current() && revision !== status.value.memoryRevision) void refreshMemories();
    }
  }
  function updateStatus(result) {
    const previous = status.value;
    const next = readMcpStatus(result);
    status.value = next;
    syncError.value = '';
    if (!previous) { loadedMemoryRevision = next.memoryRevision; return; }
    notifyChanges(projectId, previous, next, onResult);
    if (next.workspaceRevision !== previous.workspaceRevision) store.markWorkspaceChanged();
    void refreshMemories();
  }

  function invalidate() {
    clearTimeout(timer);
    return ++request;
  }
  async function readLatest() {
    if (!current()) return;
    const seq = invalidate();
    try {
      const result = await api.get(endpoint, {
        ...options, signal: AbortSignal.any?.([controller.signal, AbortSignal.timeout(10_000)]) ?? controller.signal,
      });
      if (!current() || seq !== request) return;
      updateStatus(result);
      busy.value = '';
      if (reviewedRevision === undefined && !enabled.value && result.revision === 0) reviewedRevision = 0;
      if (reviewedRevision !== result.revision) {
        // Retry busy reviews and superseded list reads on the next poll.
        if (!await store.loadPendingChangesets({ notifyProposals: true }) || !current() || seq !== request) return;
        // A package-only repair may have published a PDF without a proposal.
        if (result.revision > 0) void store.loadPublishedPdf({ refresh: true });
        reviewedRevision = result.revision;
      }
    } catch (e) {
      if (current() && seq === request) {
        syncError.value = e.message || '读取 MCP 状态失败。';
        busy.value = '';
      }
    } finally {
      if (seq === request && current() && (enabled.value || syncError.value || reviewedRevision !== status.value?.revision)) {
        timer = setTimeout(refresh, syncError.value ? 5000 : 2500);
      }
    }
  }
  function refresh() {
    if (!busy.value) return readLatest();
  }
  function beginAction(action) {
    invalidate();
    busy.value = action;
  }
  function endAction() {
    // Keep the old prompt disabled until the authoritative read-back.
    // A double-click cannot answer twice, even on a slow connection.
    void readLatest();
  }
  function dispose() {
    invalidate();
    controller.abort();
  }
  return { editor: store, endpoint, options, current, status, enabled, activities, waiting, busy, syncError,
    updateStatus, refresh, beginAction, endAction, dispose };
}
