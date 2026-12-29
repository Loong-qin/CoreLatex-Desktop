import { shallowReactive, watch } from 'vue';
import { desktopFiles } from '#editor-files';
import { api, sseGet } from '../api.js';
import { isTextFilePath } from './fileKind.js';

// CodeMirror offsets are UTF-16, zero-based and end-exclusive. Report line
// and column like the editor status bar, starting at one.
function position(doc, offset) {
  const line = doc.lineAt(offset);
  return { line: line.number, column: offset - line.from + 1 };
}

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
  const { runtime } = context;
  const { view } = runtime;
  if (editor.projectId !== projectId || editor.myRole !== 'owner' || editor.editingLocked ||
      editor.viewMode !== 'code' || editor.diffReview || editor.activeFile !== activeFile || !editor.openFiles.includes(activeFile) ||
      !view || view.state.readOnly || runtime.projectId !== projectId || runtime.filePath !== activeFile) return null;
  const file = desktopFiles.get(projectId, activeFile);
  if (!file?.refs || file.missing) return null;

  const { doc, selection } = view.state;
  const { from, to, head } = selection.main;
  const cursor = position(doc, head);
  const result = {
    activeFile, cursor, documentLength: doc.length, unsaved: !!(file.dirty || file.saving),
    selectionCount: selection.ranges.filter(range => !range.empty).length,
    selection: null, surrounding: null, visibleRange: visibleRange(view), pdfPage: context.getVisiblePdfPage?.() ?? null,
  };
  if (from < to) {
    result.selection = { from, to, start: position(doc, from), end: position(doc, to) };
    if (includeSelection) {
      const { text, truncated } = excerpt(doc, from, to, maxChars);
      Object.assign(result.selection, { text, truncated });
      // X-File-Revision is the SHA-256 of the saved UTF-8 bytes. Never bind
      // an edit to that revision unless the complete buffer still matches.
      if (!truncated && !result.unsaved && doc.length <= 1024 * 1024 && /^[a-f0-9]{64}$/.test(file.revision) &&
          file.text === doc.toString()) result.documentHash = file.revision;
    }
  }
  if (contextLines) {
    const start = doc.line(Math.max(1, cursor.line - contextLines)).from;
    const end = doc.line(Math.min(doc.lines, cursor.line + contextLines)).to;
    result.surrounding = excerpt(doc, start, end, maxChars, head);
  }
  return result;
}

// Open one stream for the routed workspace, only while an extended grant
// is confirmed. The service authenticates each request and binds its ID to
// a project and file. No text is watched, cached, saved or replayed.
export function useDesktopMcpEditor(activeSession) {
  const readers = shallowReactive(new Set());
  const current = () => {
    const session = activeSession.value;
    return session && readers.has(session.editor) ? session : null;
  };
  watch(() => !!current(), (enabled, _, onCleanup) => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let retry;
    async function respond(request) {
      if (signal.aborted || typeof request?.requestId !== 'string' || typeof request.projectId !== 'string') return;
      const { requestId, projectId } = request;
      let context = null;
      try { context = readMcpEditor(current(), request); } catch { /* Editor detached during a switch. */ }
      try {
        await api.post('/api/desktop/mcp/editor/response', { requestId, projectId, context }, {
          signal: AbortSignal.any?.([signal, AbortSignal.timeout(5000)]) ?? signal, cache: 'no-store',
        });
      } catch { /* The request may already have expired. Never resend editor text. */ }
    }
    async function connect() {
      try { await sseGet('/api/desktop/mcp/editor/requests', respond, { signal }); }
      catch (error) { if ([401, 403, 404].includes(error.status)) return; }
      if (!signal.aborted) retry = setTimeout(connect, 2000);
    }
    onCleanup(() => { clearTimeout(retry); controller.abort(); });
    void connect();
  });
  return readers;
}
