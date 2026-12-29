import { onBeforeUnmount, onMounted, ref, shallowReactive, watch } from 'vue';
import { api } from '../api.js';
import { useDesktopMcpEditor } from './desktopMcpEditor.js';

// Only the routed editor owns the next task. A cached editor, the last saved
// tab and window focus all outlive changes of the actual workspace.
export function useDesktopMcpWorkspace(activeSession, sessions) {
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
    ++sequence;
    clearInterval(heartbeat);
    clearTimeout(retry);
    window.removeEventListener('online', sync);
  });
  // A newly granted client may immediately target another open tab by name.
  // Wake cached editors that stopped polling when neither grant was enabled.
  const followChange = ref(0);
  return {
    sync,
    editorReaders: useDesktopMcpEditor(activeSession),
    awaitingAnswer: shallowReactive(new Set()),
    notifyFollowChange() { followChange.value++; },
    onFollowChange(callback) { watch(followChange, callback, { flush: 'sync' }); },
  };
}
