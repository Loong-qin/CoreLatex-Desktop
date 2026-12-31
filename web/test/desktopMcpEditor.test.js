import { afterEach, expect, it, vi } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { desktopFiles } from '../src/lib/desktopFiles.js';
import { readMcpEditor, useDesktopMcpEditor } from '../src/lib/desktopMcpEditor.js';
import { activeCodeView, selectedSource } from '../src/lib/editorSelection.js';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));

const revision = 'a'.repeat(64);
const projectId = 'alpha';
const request = { projectId, activeFile: '章节/摘要.tex' };
function open(text, selection, activeFile = request.activeFile) {
  const state = EditorState.create({ doc: text, selection,
    extensions: [EditorState.lineSeparator.of('\n'), EditorState.allowMultipleSelections.of(true)] });
  const view = { state };
  const runtime = { view, projectId, filePath: activeFile };
  const editor = { projectId, myRole: 'owner', viewMode: 'code', activeFile, openFiles: [activeFile],
    selection: { text: '已失效的选区' } };
  const session = { publicId: projectId, editor, context: { runtime, active: ref(true) } };
  const file = { refs: 1, text, revision };
  vi.spyOn(desktopFiles, 'get').mockImplementation((id, path) => id === projectId && path === activeFile ? file : null);
  const read = options => readMcpEditor(session, { projectId, activeFile, ...options });
  return { view, runtime, editor, session, file, read };
}
afterEach(() => vi.restoreAllMocks());

it('reads a split SSE event from the desktop service and replies once with the live CodeMirror range', async () => {
  const scope = effectScope();
  const { session, view } = open('第一段\n第二段', { anchor: 0, head: 3 });
  const reader = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const fetch = vi.fn(async (path, options) => {
    if (path === '/api/desktop/mcp/editor/requests') return new Response(new ReadableStream({
      start(controller) {
        reader.resolve(controller);
        options.signal.addEventListener('abort', () => controller.close());
      },
    }));
    reply.resolve({ path, options });
    return Response.json({ ok: true });
  });
  vi.stubGlobal('fetch', fetch);
  try {
    const readers = scope.run(() => useDesktopMcpEditor(shallowRef(session)));
    readers.add(session.editor);
    await nextTick();
    const stream = await reader.promise;
    const event = JSON.stringify({ ...request, requestId: 'first', contextLines: 0 });
    const bytes = new TextEncoder().encode(': ready\n\ndata: ' + event + '\n\n');
    const split = bytes.findIndex(byte => byte >= 128) + 1;
    stream.enqueue(bytes.slice(0, split));
    expect(fetch).toHaveBeenCalledOnce();
    view.state = view.state.update({ selection: { anchor: 4, head: 7 } }).state;
    stream.enqueue(bytes.slice(split));
    const { path, options } = await reply.promise;
    expect(path).toBe('/api/desktop/mcp/editor/response');
    expect(options).toMatchObject({ method: 'POST', cache: 'no-store' });
    const body = JSON.parse(options.body);
    expect(body).toMatchObject({ requestId: 'first', projectId, context: { selection: { text: '第二段' } } });
    expect(options.body).not.toContain('第一段');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    scope.stop();
    vi.unstubAllGlobals();
  }
});

it('reports a reversed primary selection, exact UTF-16 coordinates and the saved revision', () => {
  const text = '第一行\r\n图😀表\r\n末尾';
  const from = text.indexOf('图'), to = from + '图😀表'.length;
  const { read, view, session } = open(text, { anchor: to, head: from });
  view.scrollDOM = { scrollTop: 20, clientHeight: 40 };
  view.lineBlockAtHeight = height => ({ from: view.state.doc.line(1 + Math.floor(height / 20)).from });
  session.context.getVisiblePdfPage = () => 7;
  expect(read({ contextLines: 1 })).toEqual({
    activeFile: request.activeFile, cursor: { line: 2, column: 1 }, documentLength: text.length,
    documentHash: revision, unsaved: false, selectionCount: 1, pdfPage: 7,
    selection: { from, to, start: { line: 2, column: 1 }, end: { line: 2, column: 5 }, text: '图😀表', truncated: false },
    surrounding: { startLine: 1, endLine: 3, text, truncated: false },
    visibleRange: { startLine: 2, endLine: 3 },
  });
});

it('uses the same live selection as CoreAgent while a different tab is under review', () => {
  const { read, editor, runtime } = open('甲😀\n乙丙丁', { anchor: 6, head: 1 });
  editor.diffReview = { filePath: 'other.tex', current: 'private draft' };
  const selected = selectedSource(activeCodeView(editor, runtime), editor.activeFile);
  expect(selected.text).toBe('😀\n乙丙');
  const result = read();
  expect(result.selection).toMatchObject({ from: selected.from, to: selected.to, text: selected.text,
    start: { line: selected.startLine }, end: { line: selected.endLine } });
  expect(result.documentHash).toBe(revision);
  expect(JSON.stringify(result)).not.toContain('private draft');
  editor.diffReview.filePath = request.activeFile;
  expect(read()).toBeNull();
});

it('reports no selection for a cursor, ignoring stale selection badges and other inputs', () => {
  const { read } = open('未选正文', { anchor: 2 });
  expect(read()).toEqual({
    activeFile: request.activeFile, cursor: { line: 1, column: 3 }, documentLength: 4, unsaved: false,
    selectionCount: 0, selection: null, surrounding: null, visibleRange: null, pdfPage: null,
  });
});

it('counts only nonempty ranges, reads just the primary one, and omits text on metadata requests', () => {
  const { read } = open('ab cd z', EditorSelection.create([
    EditorSelection.range(0, 2), EditorSelection.range(5, 3), EditorSelection.cursor(7),
  ], 1));
  const meta = read({ includeSelection: false });
  expect(meta.selectionCount).toBe(2);
  expect(meta.selection).toEqual({ from: 3, to: 5, start: { line: 1, column: 4 }, end: { line: 1, column: 6 } });
  expect(meta).not.toHaveProperty('documentHash');
  expect(meta.surrounding).toBeNull();
  expect(read().selection.text).toBe('cd');
  expect(read({ includeSelection: false, contextLines: 1 }).surrounding.text).toBe('ab cd z');
});

it('limits both excerpts independently without separating surrogate pairs or losing the full range', () => {
  const { read } = open('很长的上文\n甲😀乙丙丁\n很长的下文', { anchor: 6, head: 12 });
  const result = read({ contextLines: 1, maxChars: 2 });
  expect(result.selection).toMatchObject({ from: 6, to: 12, text: '甲', truncated: true });
  expect(result.surrounding).toEqual({ startLine: 2, endLine: 3, text: '丁\n', truncated: true });
  expect(result).not.toHaveProperty('documentHash');
});

it('withholds the edit revision if saving, dirty, mismatched, oversized or missing a valid revision', () => {
  const { read, file } = open('新稿', { anchor: 0, head: 2 });
  for (const patch of [{ dirty: true }, { saving: Promise.resolve() }, { text: '旧稿' }, { revision: '' }]) {
    Object.assign(file, { dirty: false, saving: null, text: '新稿', revision }, patch);
    const result = read();
    expect(result.selection.text).toBe('新稿');
    expect(result.unsaved).toBe(!!(patch.dirty || patch.saving));
    expect(result).not.toHaveProperty('documentHash');
  }
  const large = open('a'.repeat(1024 * 1024 + 1), { anchor: 0, head: 1 });
  expect(large.read()).not.toHaveProperty('documentHash');
});

it('rejects hidden files, workspace files, invalid limits, stale views and uncommitted review buffers', () => {
  for (const path of ['_workspace/private.tex', '_WORKSPACE/notes.txt', '.secret', 'a/../b.tex', 'a\\b.tex', '图.pdf']) {
    expect(open('private', undefined, path).read(), path).toBeNull();
  }
  const { read, session, editor, runtime, file } = open('private', { anchor: 0, head: 7 });
  for (const options of [{ projectId: 'beta' }, { activeFile: 'new.tex' }, { maxChars: 0 }, { maxChars: 65537 },
    { includeSelection: 'false' }, { contextLines: 0.5 }, { contextLines: 101 }]) {
    expect(read(options)).toBeNull();
  }
  for (const [owner, key, value] of [
    [session, 'disposed', true], [session.context.active, 'value', false], [editor, 'openFiles', []],
    [editor, 'editingLocked', true], [editor, 'myRole', 'viewer'], [editor, 'diffReview', { filePath: request.activeFile }],
    [editor, 'viewMode', 'visual'], [editor, 'projectId', 'beta'], [editor, 'activeFile', 'new.tex'],
    [runtime, 'projectId', 'beta'], [runtime, 'filePath', 'new.tex'], [runtime, 'view', null],
    [file, 'refs', 0], [file, 'missing', true],
  ]) {
    const previous = owner[key];
    owner[key] = value;
    expect(read(), key).toBeNull();
    owner[key] = previous;
  }
});
