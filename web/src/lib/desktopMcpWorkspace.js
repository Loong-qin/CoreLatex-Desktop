import { onBeforeUnmount, onMounted, ref, shallowReactive, watch } from 'vue';
import { desktopFiles } from '#editor-files';
import { api } from '../api.js';
import { useUiStore } from '../stores/ui.js';
import { useDesktopMcpEditor } from './desktopMcpEditor.js';
import { createDesktopMcpProject, readMcpStatus } from './desktopMcpProject.js';

function busyClosing({ publicId, editor, agent, completion }, observer) {
  return desktopFiles.isSaving(publicId) || desktopFiles.firstError(publicId) ||
    editor.compile.status === 'running' || editor.compileSettingsSaving || editor.reviewBusy ||
    editor.diffReview?.busy || editor.reviewDraftStorageError || editor.reviewDrafts.size ||
    agent.streaming || agent.activeRunId || agent.pendingQuestion || agent.reconnecting || agent.connectionLost ||
    agent.compacting || agent.resetting || completion.value.trackedRunId ||
    observer?.busy.value;
}

function hasOpenDialog() {
  return [...document.querySelectorAll('[aria-modal="true"]')].some(dialog =>
    dialog.checkVisibility?.() ?? !dialog.closest('[hidden], [aria-hidden="true"], [style*="display: none"]'));
}

// Navigation completes before the editor's asynchronous project read. Wait for
// that read (or a redirect) before reporting success and the active file.
function waitForProject(session, signal) {
  if (session.editor.project || signal.aborted || !session.context.active.value) return;
  return new Promise(resolve => {
    const stop = watch(() => session.editor.project || !session.context.active.value, finish);
    function finish() {
      stop();
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

// Only the routed editor owns the next task. A cached editor, the last saved
// tab and window focus all outlive changes of the actual workspace.
export function useDesktopMcpWorkspace(activeSession, sessions, { activateProject, closeProject, updateProjectName }) {
  const ui = useUiStore();
  const manageProjects = ref(false);
  const projectListRevision = ref(0);
  function projectsChanged(projectId, name) {
    updateProjectName(projectId, name);
    // List consumers re-read the current view with their own filters. A
    // notification never closes a tab, navigates or mutates project files.
    projectListRevision.value++;
  }
  // Restored tabs can be targeted by name before their editor is mounted.
  // Bind observers to the actual store instance and generation, not to a
  // reused project ID. Editor text still requires the routed reader below.
  const projects = shallowReactive(new Map());
  watch(() => sessions.map(session => ({
    session, id: session.editor.projectId, version: session.editor.projectVersion,
  })), entries => {
    const open = new Map(entries.map(({ session }) => [session.publicId, session.editor]));
    for (const [id, observer] of projects) {
      if (open.get(id) === observer.editor && observer.current()) continue;
      observer.dispose();
      projects.delete(id);
    }
    for (const { session, id } of entries) {
      const { editor, agent, context, completion } = session;
      if (session.disposed || id !== session.publicId || projects.has(id)) continue;
      const observer = createDesktopMcpProject(editor, {
        agent,
        onResult() {
          if (!context.active.value) completion.value = { ...completion.value, unreadCompletion: true };
        },
      });
      projects.set(id, observer);
      void observer.refresh();
    }
  }, { immediate: true, flush: 'sync' });
  let sequence = 0;
  let heartbeat, retry, disposed = false;
  const snapshot = () => ({
    activeProjectId: activeSession.value?.publicId ?? null,
    openProjectIds: sessions.map(session => session.publicId),
    // Heartbeats carry paths only. Extended clients request editor text separately.
    activeFiles: Object.fromEntries(sessions.flatMap(({ publicId, editor }) => {
      const { activeFile, diffReview } = editor;
      return editor.projectId === publicId && activeFile && !(diffReview?.missing && diffReview.filePath === activeFile)
        ? [[publicId, activeFile]] : [];
    })),
  });
  async function sync() {
    if (disposed) return false;
    clearTimeout(retry);
    // An epoch-based counter also orders outstanding requests across reloads.
    const next = Math.floor((performance.timeOrigin + performance.now()) * 1000);
    const sent = sequence = Math.max(sequence + 1, next);
    try {
      const result = await api.post('/api/desktop/mcp/workspace', { ...snapshot(), sequence: sent },
        { signal: AbortSignal.timeout(5000) });
      if (sent === sequence) manageProjects.value = result?.manageProjects === true;
      return result?.ok !== false;
    } catch {
      if (sent === sequence) retry = setTimeout(sync, 2000);
      return false;
    }
  }
  async function changeTab({ projectId, action, signal, valid }) {
    const find = () => sessions.find(tab => tab.publicId === projectId);
    const before = find();
    const active = activeSession.value;
    if (action === 'close' && !before) return 'PROJECT_UNAVAILABLE';
    // The heartbeat says only that *some* grant can manage projects. Verify
    // the target's scope again, including when the project has no open tab.
    const status = readMcpStatus(await api.get(`/api/projects/${encodeURIComponent(projectId)}/desktop-mcp`,
      { signal, cache: 'no-store' }));
    if (!status.project.manageProjects && !status.follow?.manageProjects) return 'PROJECT_UNAVAILABLE';
    const current = () => valid() && find() === before && !before?.disposed;
    if (!current() || activeSession.value !== active) return 'WORKSPACE_CHANGED';
    const movesFocus = action === 'open' ? before !== active : before === active;
    const allowed = () => current() && !(movesFocus && hasOpenDialog());
    if (!allowed()) return 'PROJECT_BUSY';

    let name, opened;
    if (action === 'open') {
      if (movesFocus && await activateProject({ publicId: projectId }, allowed)) return 'WORKSPACE_CHANGED';
      opened = activeSession.value;
      if (opened?.publicId !== projectId) return 'WORKSPACE_CHANGED';
      await waitForProject(opened, signal);
      const { editor } = opened;
      if (!editor.project || editor.projectId !== projectId || editor.myRole !== 'owner' || editor.readOnly) {
        return 'PROJECT_UNAVAILABLE';
      }
      name = editor.project.name;
    } else {
      const canClose = () => allowed() && !busyClosing(before, projects.get(projectId));
      // The observer may still show a task that just finished. Use the live
      // server response for tasks and keep watching local edits during flush.
      if (status.activities.length || !canClose()) return 'PROJECT_BUSY';
      name = before.editor.project?.name || before.context.name.value;
      if (!await closeProject(before, canClose)) {
        return current() && activeSession.value === active ? 'PROJECT_BUSY' : 'WORKSPACE_CHANGED';
      }
    }
    const synced = await sync();
    if (!synced || !valid() || (opened ? activeSession.value !== opened : !!find())) return 'WORKSPACE_CHANGED';
    if (movesFocus || !opened) ui.toast(`MCP 已${opened ? '打开' : '关闭'}项目标签${name ? '「' + name + '」' : ''}`);
  }
  onMounted(() => {
    watch(snapshot, sync, { immediate: true });
    heartbeat = setInterval(sync, 15_000);
    window.addEventListener('online', sync);
  });
  onBeforeUnmount(() => {
    disposed = true;
    for (const observer of projects.values()) observer.dispose();
    projects.clear();
    ++sequence;
    clearInterval(heartbeat);
    clearTimeout(retry);
    window.removeEventListener('online', sync);
  });
  // A newly granted client may immediately target another open tab by name.
  // Wake cached editors that stopped polling when neither grant was enabled.
  return {
    sync, projects, projectListRevision,
    editorReaders: useDesktopMcpEditor(activeSession, { manageProjects, changeTab, projectsChanged }),
    notifyFollowChange() {
      for (const observer of projects.values()) void observer.refresh();
    },
  };
}
