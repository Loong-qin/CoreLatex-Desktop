import { onBeforeUnmount, onMounted, shallowReactive, watch } from 'vue';
import { api } from '../api.js';
import { useDesktopMcpEditor } from './desktopMcpEditor.js';
import { createDesktopMcpProject } from './desktopMcpProject.js';

// Only the routed editor owns the next task. A cached editor, the last saved
// tab and window focus all outlive changes of the actual workspace.
export function useDesktopMcpWorkspace(activeSession, sessions) {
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
  let heartbeat, retry;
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
    clearTimeout(retry);
    // An epoch-based counter also orders outstanding requests across reloads.
    const next = Math.floor((performance.timeOrigin + performance.now()) * 1000);
    const sent = sequence = Math.max(sequence + 1, next);
    try {
      await api.post('/api/desktop/mcp/workspace', { ...snapshot(), sequence: sent },
        { signal: AbortSignal.timeout(5000) });
      return true;
    } catch {
      if (sent === sequence) retry = setTimeout(sync, 2000);
      return false;
    }
  }
  onMounted(() => {
    watch(snapshot, sync, { immediate: true });
    heartbeat = setInterval(sync, 15_000);
    window.addEventListener('online', sync);
  });
  onBeforeUnmount(() => {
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
    sync, projects,
    editorReaders: useDesktopMcpEditor(activeSession),
    notifyFollowChange() {
      for (const observer of projects.values()) void observer.refresh();
    },
  };
}
