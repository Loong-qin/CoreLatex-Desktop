import { shallowReactive, watch } from 'vue';
import { desktopFiles } from '#editor-files';
import { api, sseGet } from '../api.js';
import { isTextFilePath } from './fileKind.js';
import { activeCodeView, documentPosition, primaryRange } from './editorSelection.js';

function excerpt(doc, from, to, limit, center = from) {
  // A selection starts at its first character. For surrounding lines, keep
  // the cursor in the returned window even when a single line is very long.
  let start = Math.max(from, Math.min(center - Math.floor(limit / 2), to - limit));
  let end = Math.min(to, start + limit);
  if (start > from && /[\uDC00-\uDFFF]/.test(doc.sliceString(start, start + 1))) start++;
  if (end < to && /[\uD800-\uDBFF]/.test(doc.sliceString(end - 1, end))) end--;
  return { text: doc.sliceString(start, end), truncated: start !== from || end !== to,
    startLine: doc.lineAt(start).number, endLine: doc.lineAt(end).number };
}

function visibleRange(view) {
  const { scrollDOM, state } = view;
  if (!scrollDOM?.clientHeight) return null;
  const line = y => state.doc.lineAt(view.lineBlockAtHeight(y).from).number;
  return { startLine: line(scrollDOM.scrollTop), endLine: line(scrollDOM.scrollTop + scrollDOM.clientHeight - 1) };
}

export function readMcpEditor(session, {
  projectId, activeFile, includeSelection = true, contextLines = 0, maxChars = 16000,
}) {
  if (!session || session.disposed || !session.context.active.value || projectId !== session.publicId ||
      typeof activeFile !== 'string' || /[\\:\x00-\x1f\x7f]/.test(activeFile) ||
      activeFile.split('/').some(part => !part || part.startsWith('.') || part.toLowerCase() === '_workspace' || /[. ]$/.test(part)) ||
      !isTextFilePath(activeFile) || typeof includeSelection !== 'boolean' ||
      !Number.isSafeInteger(contextLines) || contextLines < 0 || contextLines > 100 ||
      !Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > 65536) return null;

  const { editor, context } = session;
  const view = activeCodeView(editor, context.runtime);
  if (editor.projectId !== projectId || editor.myRole !== 'owner' || editor.editingLocked ||
      editor.viewMode !== 'code' || editor.diffReview?.filePath === activeFile || editor.activeFile !== activeFile ||
      !editor.openFiles.includes(activeFile) || !view || view.state.readOnly) return null;
  const file = desktopFiles.get(projectId, activeFile);
  if (!file?.refs || file.missing) return null;

  const { doc, selection } = view.state;
  const { head } = selection.main;
  const cursor = documentPosition(doc, head);
  const result = {
    activeFile, cursor, documentLength: doc.length, unsaved: !!(file.dirty || file.saving),
    selectionCount: selection.ranges.filter(range => !range.empty).length,
    selection: primaryRange(view.state), surrounding: null, visibleRange: visibleRange(view), pdfPage: context.getVisiblePdfPage?.() ?? null,
  };
  if (result.selection && includeSelection) {
    const { from, to } = result.selection;
    const { text, truncated } = excerpt(doc, from, to, maxChars);
    Object.assign(result.selection, { text, truncated });
    // Never bind an edit to the saved revision unless the entire buffer matches.
    if (!truncated && !result.unsaved && doc.length <= 1024 * 1024 && /^[a-f0-9]{64}$/.test(file.revision) &&
        file.text === doc.toString()) result.documentHash = file.revision;
  }
  if (contextLines) {
    const start = doc.line(Math.max(1, cursor.line - contextLines)).from;
    const end = doc.line(Math.min(doc.lines, cursor.line + contextLines)).to;
    result.surrounding = excerpt(doc, start, end, maxChars, head);
  }
  return result;
}

// Project management keeps the same stream alive across tab switches and
// on the home page. Only the routed, extended reader can return editor text.
export function useDesktopMcpEditor(activeSession, { manageProjects, changeTab, projectsChanged } = {}) {
  const readers = shallowReactive(new Set());
  const handled = new Map();
  let changing = false;
  const current = () => {
    const session = activeSession.value;
    return session && readers.has(session.editor) ? session : null;
  };
  watch(() => manageProjects?.value || !!current(), (enabled, _, onCleanup) => {
    if (!enabled) return;
    let retry, stream, stopped = false;
    async function post(reply, signal) {
      try {
        await api.post('/api/desktop/mcp/editor/response', reply, {
          signal: AbortSignal.any?.([signal, AbortSignal.timeout(5000)]) ?? signal, cache: 'no-store',
        });
      } catch { /* A request may already have expired. Never resend a reply. */ }
    }
    async function respond(request, streamSignal) {
      if (streamSignal.aborted || typeof request?.projectId !== 'string' || !/^[\w-]{1,128}$/.test(request.projectId)) return;
      const { requestId, projectId, action, expiresAt } = request;
      if (action === 'projects_changed') {
        if (manageProjects?.value && requestId === undefined && typeof request.name === 'string' && request.name.trim() &&
            typeof request.archived === 'boolean' && typeof request.deleted === 'boolean') {
          projectsChanged(projectId, request.name);
        }
        return;
      }
      if (typeof requestId !== 'string' || !requestId) return;
      const reply = { requestId, projectId };
      if (action === undefined) {
        reply.context = null;
        try { reply.context = readMcpEditor(current(), request); } catch { /* Editor detached during a switch. */ }
        return post(reply, streamSignal);
      }
      const now = Date.now();
      if (!manageProjects?.value || !changeTab || !['open', 'close'].includes(action) ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= now) return;
      // Remember only unexpired action IDs, including across reconnects. Never
      // enqueue another navigation behind a pending save or a route guard.
      for (const [id, expiry] of handled) if (expiry <= now) handled.delete(id);
      if (handled.has(requestId)) return;
      handled.set(requestId, expiresAt);
      const controller = new AbortController();
      const { signal } = controller;
      const abort = () => controller.abort();
      const timeout = setTimeout(abort, Math.min(expiresAt - now, 0x7fffffff));
      streamSignal.addEventListener('abort', abort, { once: true });
      const valid = () => manageProjects.value && !signal.aborted && Date.now() < expiresAt;
      try {
        let code = 'PROJECT_BUSY';
        if (!changing) {
          changing = true;
          try { code = await changeTab({ projectId, action, signal, valid }); }
          catch { code = 'PROJECT_UNAVAILABLE'; }
          finally { changing = false; }
        }
        if (!valid()) return;
        reply.ok = !code;
        if (code) reply.code = ['PROJECT_BUSY', 'WORKSPACE_CHANGED'].includes(code) ? code : 'PROJECT_UNAVAILABLE';
        await post(reply, signal);
      } finally {
        clearTimeout(timeout);
        streamSignal.removeEventListener('abort', abort);
      }
    }
    async function connect() {
      stream = new AbortController();
      const { signal } = stream;
      try { await sseGet('/api/desktop/mcp/editor/requests', request => respond(request, signal), { signal }); }
      catch (error) { if ([401, 403, 404].includes(error.status)) return; }
      finally { stream.abort(); }
      if (!stopped) retry = setTimeout(connect, 2000);
    }
    onCleanup(() => { stopped = true; clearTimeout(retry); stream.abort(); });
    void connect();
  }, { immediate: true });
  return readers;
}
