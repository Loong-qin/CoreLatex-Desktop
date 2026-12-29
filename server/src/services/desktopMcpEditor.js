import express from 'express';
import { randomUUID } from 'node:crypto';
import { projectDir } from '../config.js';
import { isTextFile } from '../util.js';
import { sourceTarget } from './externalFiles.js';

// Only the authenticated desktop window can subscribe or reply. No editor text
// is included in the workspace heartbeat, persisted, or replayed after reconnect.
export function mountMcpEditor(app, workspace, ErrorType) {
  const pending = new Map();
  let stream, closed = false;
  const unavailable = () => new ErrorType('EDITOR_UNAVAILABLE',
    '请在桌面版切回当前任务锁定的项目，打开源码编辑器并重新获取选区。');
  function close() {
    const old = stream;
    stream = null;
    for (const entry of pending.values()) entry.finish(null);
    if (old && !old.destroyed) old.end();
  }
  app.get('/api/desktop/mcp/editor/requests', (_req, res) => {
    if (closed) return res.sendStatus(503);
    close();
    stream = res;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(': ready\n\n');
    const timer = setInterval(() => res.write(': keepalive\n\n'), 20_000);
    timer.unref();
    res.once('close', () => {
      clearInterval(timer);
      if (stream === res) close();
    });
  });
  app.post('/api/desktop/mcp/editor/response', express.json({ limit: '1mb' }), (req, res) => {
    const { requestId, projectId, context } = req.body ?? {};
    const entry = pending.get(requestId);
    const ok = !!entry && projectId === entry.editor.projectId;
    if (ok) entry.finish(context);
    res.set('Cache-Control', 'no-store').json({ ok });
  });

  function request(project, { includeSelection = true, contextLines = 0, maxChars = 16000 }, signal) {
    signal.throwIfAborted();
    const editor = workspace.activeEditor(project.public_id);
    if (!editor || !stream || stream.destroyed || !isTextFile(editor.activeFile)) throw unavailable();
    if (pending.size >= 32) throw new ErrorType('EDITOR_BUSY', '编辑器请求过多，请稍后重试。');
    const { stat } = sourceTarget(projectDir(project.id), editor.activeFile);
    if (!stat) throw unavailable();
    const options = { includeSelection, contextLines, maxChars };
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => finish(null);
      const timer = setTimeout(cancel, 5000);
      function finish(raw) {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (signal.aborted) return reject(signal.reason);
        const context = workspace.activeEditor(project.public_id) === editor &&
          raw?.activeFile === editor.activeFile && editorFields(raw, options);
        if (!context) return reject(unavailable());
        resolve({ context, editor });
      }
      pending.set(requestId, { editor, finish });
      signal.addEventListener('abort', cancel, { once: true });
      stream.write('data: ' + JSON.stringify({ requestId, ...editor, ...options }) + '\n\n');
    });
  }
  return { request, shutdown() { closed = true; close(); } };
}

// Copy only requested fields. Never spread renderer objects into a tool result.
function editorFields(raw, { includeSelection, contextLines, maxChars }) {
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const point = p => positive(p?.line) && positive(p?.column) && { line: p.line, column: p.column };
  const lines = r => positive(r?.startLine) && positive(r.endLine) && r.startLine <= r.endLine &&
    { startLine: r.startLine, endLine: r.endLine };
  const excerpt = r => typeof r.text === 'string' && r.text.isWellFormed() && r.text.length <= maxChars &&
    !r.text.includes('\0') && typeof r.truncated === 'boolean' && { text: r.text, truncated: r.truncated };
  const { activeFile, unsaved, documentLength, documentHash, selection, selectionCount, pdfPage } = raw;
  const cursor = point(raw.cursor);
  if (!cursor || typeof unsaved !== 'boolean' || !Number.isSafeInteger(documentLength) || documentLength < 0 ||
    !Number.isSafeInteger(selectionCount) || selectionCount < 0) return null;
  const result = { activeFile, cursor, unsaved, documentLength, selectionCount, selection: null,
    visibleRange: lines(raw.visibleRange) || null, pdfPage: positive(pdfPage) ? pdfPage : null };
  if (selection) {
    const { from, to } = selection;
    const start = point(selection.start), end = point(selection.end);
    if (!start || !end || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
        from < 0 || from >= to || to > documentLength || !selectionCount) return null;
    result.selection = { from, to, start, end };
    if (includeSelection) {
      const text = excerpt(selection);
      if (!text || (!text.truncated && text.text.length !== to - from)) return null;
      Object.assign(result.selection, text);
    }
  }
  if (contextLines && raw.surrounding) {
    const range = lines(raw.surrounding), text = excerpt(raw.surrounding);
    if (!range || !text) return null;
    result.surrounding = { ...range, ...text };
  }
  if (typeof documentHash === 'string' && /^[a-f0-9]{64}$/.test(documentHash)) result.documentHash = documentHash;
  return result;
}
