// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import { redo, undo } from '@codemirror/commands';
import { api } from '../src/api.js';
import { desktopFiles } from '../src/lib/desktopFiles.js';
import { setReviewFocus } from '../src/lib/editableReview.js';
import { editorRuntime } from '../src/lib/editorRuntime.js';
import { createEditorNavigator } from '../src/lib/editorNavigation.js';
import { loadReviewDrafts } from '../src/lib/reviewDrafts.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import CodeEditor from '../src/components/editor/CodeEditor.vue';
import ChangesetBar from '../src/components/editor/ChangesetBar.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));
vi.mock('../src/components/editor/FilePreview.vue', () => ({ default: () => null }));

const projectId = 'inline-review';
const filePath = 'main.tex';
const otherPath = 'other.tex';
const proposalId = 9;
const url = `/api/projects/${projectId}`;
let app, pinia;
afterEach(() => {
  app?.unmount();
  disposePinia(pinia);
  vi.restoreAllMocks();
  localStorage.clear();
});

async function openReview(base, current, { reviewProof = 'proof-7', viewMode = 'code', staged = false,
  externalAgent = 'CoreLatex MCP', missing = false } = {}) {
  // CodeMirror measures the selection even though jsdom has no layout engine.
  vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(new Range(), {
    getClientRects: () => [], getBoundingClientRect: () => new DOMRect(),
  }));
  pinia = createPinia();
  const editor = useEditorStore(pinia);
  const ui = useUiStore(pinia);
  vi.spyOn(ui, 'toast').mockImplementation(() => {});
  vi.spyOn(ui, 'confirm').mockResolvedValue(true);
  let pending = [{
    id: staged ? proposalId : 1, status: 'pending', applied: !staged,
    ...(staged && { manualOnly: true, proposalRevision: 0, ...(externalAgent && { externalAgent }) }),
    files: [{ filePath, status: 'pending', applied: !staged, adds: 2, dels: missing ? 0 : 2 }],
  }];
  const reviewPath = `${url}/review/base?file=${filePath}` + (staged ? `&proposalId=${proposalId}` : '');
  let snapshot = { base, current, pending: true, revision: 7, reviewProof, ...(staged && { proposalId, missing }) };
  vi.spyOn(api, 'raw').mockImplementation(async path => {
    if (path === `${url}/file?path=${otherPath}&text=1`) return new Response('other\n', { headers: { 'X-File-Revision': 'other' } });
    if (snapshot.missing) throw Object.assign(new Error('文件不存在'), { status: 404 });
    return new Response(staged ? snapshot.base : snapshot.current, {
      headers: { 'X-File-Revision': `disk-${snapshot.revision}` },
    });
  });
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === reviewPath) return { ...snapshot };
    if (path === `${url}/changesets?status=pending`) return { changesets: snapshot.pending ? pending : [] };
    if (path === `${url}/tree?excludeWorkspace=1`) return { tree: [{ path: filePath }] };
    throw new Error(`Unexpected GET ${path}`);
  });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true, revision: 'saved' });
  editor.projectId = projectId;
  editor.pendingChangesets = pending;
  editor.viewMode = viewMode;
  editor.openFile(missing ? otherPath : filePath);
  const root = document.createElement('div');
  app = createApp(() => [h(ChangesetBar), editor.viewMode === 'code' && h(CodeEditor)]).use(pinia).use(ElementPlus);
  app.mount(root);
  const findButton = label => [...root.querySelectorAll('.changeset-bar button, .draft-alert button')].find(el =>
    el.textContent.trim() === label || el.getAttribute('aria-label') === label);
  const click = label => {
    const button = findButton(label);
    expect(button?.disabled, label).toBe(false);
    button.click();
  };
  if (viewMode === 'code') await vi.waitFor(() => expect(editorRuntime.view).toBeTruthy());
  else expect(editorRuntime.view).toBeNull();
  click('审查');
  await vi.waitFor(() => expect(root.querySelector('.cm-diff-add, .cm-diff-del-widget')).toBeTruthy());
  const view = editorRuntime.view;
  const text = () => view.state.doc.toString();
  async function replace(find, insert) {
    const anchor = text().indexOf(find);
    expect(anchor).toBeGreaterThanOrEqual(0);
    view.dispatch({ selection: { anchor, head: anchor + find.length } });
    view.dispatch({ ...view.state.replaceSelection(insert), userEvent: 'input.type' });
    await nextTick();
  }
  function setSnapshot(nextCurrent, nextBase = nextCurrent, stillMissing = false) {
    const revision = snapshot.revision + 1;
    snapshot = { current: nextCurrent, base: nextBase, pending: nextBase !== nextCurrent,
      ...(staged && { proposalId, missing: stillMissing }),
      revision, reviewProof: `proof-${revision}` };
  }
  async function publishRound(nextCurrent) {
    if (nextCurrent !== undefined) setSnapshot(nextCurrent, snapshot.base, snapshot.missing);
    const [cs] = pending;
    pending = [{ ...cs, proposalRevision: cs.proposalRevision + 1,
      files: [{ ...cs.files[0], reviewRevision: snapshot.revision }] }];
    await editor.loadPendingChangesets({ notifyProposals: true });
  }
  async function decide(label, nextCurrent, nextBase, stillMissing) {
    const before = post.mock.calls.length;
    post.mockImplementationOnce(async (path, body) => {
      setSnapshot(nextCurrent, nextBase, stillMissing);
      if (staged && snapshot.pending) {
        const [cs] = pending;
        pending = [{ ...cs, proposalRevision: cs.proposalRevision + 1, files: cs.files.map(file => ({
          ...file, reviewRevision: snapshot.revision, partiallyAccepted: file.partiallyAccepted || body.action === 'accept',
        })) }];
      }
      const changesets = snapshot.pending ? pending : [];
      const result = { ...snapshot, filePath, resolved: true };
      if (staged && path.endsWith('/resolve-batch')) return { ok: true, results: [], changesets,
        proposalResults: [{ id: proposalId, filePath, expectedRevision: 0, status: body.action === 'accept' ? 'accepted' : 'reverted' }] };
      return path === `${url}/review/resolve-batch`
        ? { ok: true, results: [result], changesets } : { ...result, changesets };
    });
    click(label);
    await vi.waitFor(() => {
      expect(post).toHaveBeenCalledTimes(before + 1);
      expect(editor.reviewBusy).toBe(false);
    });
    return post.mock.calls[before];
  }
  return { editor, view, root, text, click, findButton, replace, setSnapshot, publishRound, decide, post };
}

function expectCurrent(view, deleted, added) {
  const find = selector => [...view.contentDOM.querySelectorAll(selector)];
  const widgets = find('.cm-diff-del-widget.cm-diff-current');
  const lines = find('.cm-line.cm-diff-add.cm-diff-current');
  expect(widgets.map(el => el.textContent)).toEqual(deleted);
  // CodeMirror may place the old-side widget inside the first green line.
  expect(lines.map(el => view.state.doc.lineAt(view.posAtDOM(el)).text)).toEqual(added);
  const elements = [...widgets, ...lines];
  expect(find('.cm-diff-current')).toHaveLength(elements.length);
  for (const [edge, element] of [['start', elements[0]], ['end', elements.at(-1)]]) {
    const markers = find('.cm-diff-current-' + edge);
    expect(markers).toHaveLength(element ? 1 : 0);
    if (element) expect(markers[0]).toBe(element);
  }
}

it.each([false, true])('compiles green edits without applying them, including after leaving review (MCP=%s)', async staged => {
  const current = 'title\nnew\nend';
  const { editor, replace, click, post } = await openReview('title\nold\nend', current, { staged });
  await replace('new', 'my draft');
  const build = { status: 'success', jobId: 'review-1', pdfJobId: 'review-1', pdfUrl: 'review.pdf',
    reviewPreview: true, logUrl: 'review.log' };
  post.mockResolvedValue(build);
  for (const leave of [false, true]) {
    if (leave) { click('退出审阅'); await nextTick(); }
    await editor.compileProject();
    expect(post).toHaveBeenCalledTimes(leave ? 2 : 1);
    const [path, body] = post.mock.calls.at(-1);
    expect(path).toBe(url + '/compile');
    expect(body.reviewDrafts).toEqual([{
      filePath, current, revision: 7, reviewProof: 'proof-7', ...(staged && { proposalId }),
      edits: [{ baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 2, editedText: 'my draft\n' }],
    }]);
    expect(editor.compile).toMatchObject({ ...build, pdfReviewPreview: true });
    expect(editor.versionsStamp).toBe(0);
    expect(editor.reviewDrafts.get(filePath).edits).toEqual({ 0: 'my draft\n' });
    expect(editor.pendingChangesets).toHaveLength(1);
  }
  post.mockResolvedValueOnce({ status: 'failed', reviewPreview: true, jobId: 'review-2', logUrl: 'error.log' });
  await editor.compileProject();
  expect(editor.compile).toMatchObject({ status: 'failed', pdfUrl: build.pdfUrl, pdfReviewPreview: true, logUrl: 'error.log' });
});

it('navigates from a preview to the correct line of a proposed file that has no disk copy', async () => {
  const current = 'new file\nsecond line\n';
  const { editor, click, post, replace } = await openReview('', current, { staged: true, missing: true });
  await replace('new file', 'my first line\nmy second line');
  click('退出审阅');
  await vi.waitFor(() => expect(editorRuntime.filePath).toBe(otherPath));
  expect(editor.openFiles).not.toContain(filePath);
  expect(await editor.openCompiledReview(filePath)).toBe(true);
  const navigator = createEditorNavigator(editor, editorRuntime);
  expect(await navigator.open(filePath, { line: 2, col: 3 })).toBe(true);
  const { doc, selection } = editorRuntime.view.state;
  expect(doc.toString()).toBe('my first line\nmy second line\nsecond line\n');
  expect(selection.main.head).toBe(doc.line(3).from + 3);
  expect(editor.diffReview).toMatchObject({ filePath, proposalId, missing: true });
  expect(post).not.toHaveBeenCalled();
});

it('refreshes the compiled preview after rejection of the last MCP change', async () => {
  const { editor, decide, post } = await openReview('old\n', 'new\n', { staged: true });
  post.mockResolvedValueOnce({ status: 'success', reviewPreview: true, jobId: 'review-1',
    pdfJobId: 'review-1', pdfUrl: 'draft.pdf' });
  await editor.compileProject();
  expect(editor.reviewCompileRequested).toBe(false);
  await decide('撤销此修改', 'old\n');
  expect(editor.pendingChangesets).toHaveLength(0);
  expect(editor.reviewCompileRequested).toBe(true);
});

it('focuses identical changes by index without mutating the other widgets or the document', async () => {
  const current = 'new\nsame\nnew\n';
  const { view, text, post } = await openReview('old\nsame\nold\n', current);
  for (const index of [1, 0, -1]) {
    view.dispatch({ effects: setReviewFocus.of(index) });
    for (const selector of ['.cm-diff-del-widget', '.cm-line.cm-diff-add']) {
      const items = [...view.contentDOM.querySelectorAll(selector)];
      expect(items.map(el => el.classList.contains('cm-diff-current'))).toEqual([index === 0, index === 1]);
    }
  }
  expectCurrent(view, [], []);
  expect(text()).toBe(current);
  expect(post).not.toHaveBeenCalled();
});

it.each([false, true])('uses the same inline actions and focus for replacements, deletions and additions (MCP=%s)', async staged => {
  const base = 'head\nold\nmiddle\nremoved\ntail\n';
  const current = 'head\nnew\nmiddle\ntail\ninserted\n';
  const { view, root, click, text, post } = await openReview(base, current, { staged });
  const actions = () => [...root.querySelectorAll('.cs-file button')].map(el => el.textContent.trim() || el.getAttribute('aria-label'));
  expect(actions()).toEqual(['上一处修改', '下一处修改', '保留此修改', '撤销此修改']);
  expect(root.querySelector('.rev-pos').textContent.trim()).toBe('1/3');
  expectCurrent(view, ['old'], ['new']);
  click('下一处修改');
  await nextTick();
  expectCurrent(view, ['removed'], []);
  expect(view.contentDOM.querySelectorAll('.cm-diff-add')).toHaveLength(2);
  expect(view.contentDOM.querySelectorAll('.cm-diff-del-widget')).toHaveLength(2);
  click('下一处修改');
  await nextTick();
  expectCurrent(view, [], ['inserted']);
  click('上一处修改');
  await nextTick();
  expectCurrent(view, ['removed'], []);
  view.dispatch({ selection: { anchor: view.state.doc.line(2).from + 1 } });
  await nextTick();
  expectCurrent(view, ['old'], ['new']);
  click('退出审阅');
  await nextTick();
  expectCurrent(view, [], []);
  expect(actions()).toEqual(['审查', '撤销', '应用']);
  expect(text()).toBe(staged ? base : current);
  expect(post).not.toHaveBeenCalled();
});

it('moves the caret off the previous draft when clicking a replacement or deletion widget', async () => {
  const base = 'old\ncontext\ndeleted\ntail\n';
  const current = 'new\ncontext\ntail\nlast\n';
  const { view, editor, text } = await openReview(base, current);
  view.dispatch({ selection: { anchor: current.indexOf('last') } });
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(2);
  view.contentDOM.querySelector('.cm-diff-del').click();
  await nextTick();
  expect(view.state.selection.main.head).toBe(0);
  view.dispatch({ ...view.state.replaceSelection('x'), userEvent: 'input.type' });
  await nextTick();
  expect(text()).toBe('x' + current);
  view.contentDOM.querySelectorAll('.cm-diff-del')[1].click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(1);
  view.dispatch({ ...view.state.replaceSelection('y'), userEvent: 'input.type' });
  expect(text()).toBe('x' + current);
});

it('selects clicked review rows after a draft expands and submits only the selected deletion', async () => {
  const base = 'head\nsame old sentence\nmiddle\nremoved\ntail\nend\n';
  const current = 'head\nsame new sentence\nmiddle\ntail\ninsert A\ninsert B\nend\n';
  const { editor, view, replace, decide, post, text } = await openReview(base, current);
  const rows = selector => [...view.contentDOM.querySelectorAll(selector)];
  expect(editor.diffReview.hunks).toHaveLength(3);
  rows('.cm-diff-del-mark')[0].click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(0);
  expectCurrent(view, ['same old sentence'], ['same new sentence']);
  await replace('same new sentence', 'draft first\ndraft second');

  rows('.cm-line.cm-diff-add').at(-1).click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(2);
  expectCurrent(view, [], ['insert A', 'insert B']);
  // The unchanged tail shares its start position with the deletion widget.
  rows('.cm-line').find(line => line.textContent.endsWith('tail')).click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(2);
  rows('.cm-diff-del').at(-1).click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(1);
  expectCurrent(view, ['removed'], []);
  expect(post).not.toHaveBeenCalled();
  const [path, body] = await decide('保留此修改', current, base.replace('removed\n', ''));
  expect(path).toBe(`${url}/review/hunk`);
  expect(body).toMatchObject({ action: 'accept', current, base, revision: 7, reviewProof: 'proof-7',
    baseFrom: 4, baseTo: 4, docFrom: 4, docTo: 3 });
  expect(body).not.toHaveProperty('editedText');
  expect(text()).toBe(current.replace('same new sentence', 'draft first\ndraft second'));
  expect(editor.reviewDrafts.get(filePath).edits).toEqual({ 0: 'draft first\ndraft second\n' });
});

it('selects the last of two identical deletion widgets in a read-only document', async () => {
  const base = 'head\nremoved\nmiddle\nremoved\n';
  const current = 'head\nmiddle\n';
  const { editor, view, decide } = await openReview(base, current);
  expect(view.state.readOnly).toBe(true);
  view.contentDOM.querySelectorAll('.cm-diff-del-widget')[1].click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(1);
  expectCurrent(view, ['removed'], []);
  expect(view.contentDOM.querySelectorAll('.cm-diff-del-widget')[1].classList.contains('cm-diff-current')).toBe(true);
  const [, body] = await decide('撤销此修改', current + 'removed\n', base);
  expect(body).toMatchObject({ action: 'revert', current, baseFrom: 4, baseTo: 4, docFrom: 3, docTo: 2 });
  expect(body).not.toHaveProperty('editedText');
});

it('allows edits only inside green lines, keeping unchanged lines and deleted widgets read-only', async () => {
  const current = 'head\nnew\nmiddle\ntail\ninserted\n';
  const { editor, view, root, text, replace, post } = await openReview('head\nold\nmiddle\nremoved\ntail\n', current);
  const deleted = [...root.querySelectorAll('.cm-diff-del-widget')];
  expect(deleted.map(el => el.textContent)).toEqual(['old', 'removed']);
  for (const widget of deleted) expect(widget.contentEditable).toBe('false');
  expect(view.state.readOnly).toBe(false);
  expect(view.contentDOM.getAttribute('contenteditable')).toBe('true');
  expect(root.querySelector('.cs-mode').textContent).toContain('绿色区域可编辑');

  const { from, to } = view.state.doc.line(2);
  for (const changes of [
    { from: 1, insert: 'x' },
    { from: view.state.doc.line(4).from, insert: 'x' }, // deletion-only hunk
    { from: from - 1, to: from + 1, insert: 'x' },
    { from: to, to: to + 1, insert: '' },
    { from, to: view.state.doc.line(5).to, insert: 'x' },
    [{ from, insert: 'allowed' }, { from: to + 2, insert: 'blocked' }],
  ]) {
    view.dispatch({ changes, userEvent: 'input.paste' });
    expect(text()).toBe(current);
  }
  await replace('new', 'rewritten');
  expect(text()).toBe('head\nrewritten\nmiddle\ntail\ninserted\n');
  expect(root.querySelector('.cm-diff-add').textContent).toContain('rewritten');
  expect(root.querySelector('.draft-note').textContent).toContain('手改 1 处');
  expect(editor.diffReview.hunkIdx).toBe(0);
  expect(editor.diffReviewSyncing).toBe(false);
  expect(editor.pendingChangesets).toHaveLength(1);
  await desktopFiles.flush(projectId);
  expect(desktopFiles.get(projectId, filePath).text).toBe(current);
  expect(post).not.toHaveBeenCalled();
});

it.each([
  ['\n', '修订'], ['\r\n', '修订'], ['', '修订'], ['', ''],
])('accepts the original line ending %j with replacement %j', async (ending, replacement) => {
  const base = 'head\nold' + ending;
  const current = 'head\nnew' + ending;
  const accepted = 'head\n' + replacement + ending;
  const { editor, view, text, replace, decide, post } = await openReview(base, current);
  await replace('new', replacement);
  expect(text()).toBe(accepted);
  const [path, body] = await decide('保留此修改', accepted);
  expect(path).toBe(`${url}/review/hunk`);
  expect(body).toMatchObject({
    file: filePath, action: 'accept', revision: 7, reviewProof: 'proof-7', base, current,
    baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 2, editedText: replacement + ending,
  });
  expect(editor.diffReview).toBeNull();
  expect(editor.pendingChangesets).toEqual([]);
  expect(loadReviewDrafts(projectId).size).toBe(0);
  expect(text()).toBe(accepted);
  expect(view.dom.querySelector('.cm-diff-add')).toBeNull();
  expect(undo(view)).toBe(false);
  view.dispatch({ changes: { from: 0, insert: 'normal ' }, userEvent: 'input.type' });
  await desktopFiles.flush(projectId);
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1][0]).toBe(`${url}/files`);
  expect(post.mock.calls[1][1]).toMatchObject({ path: filePath, content: 'normal ' + accepted, expectedRevision: 'disk-8' });
});

it('still accepts a pure deletion without sending an edit', async () => {
  const current = 'head\ntail\n';
  const { editor, click, decide } = await openReview('head\nremoved\ntail\n', current);
  click('下一处修改');
  await nextTick();
  const [path, body] = await decide('保留此修改', current);
  expect(path).toBe(`${url}/review/hunk`);
  expect(body).toMatchObject({ action: 'accept', current, baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 1 });
  expect(body).not.toHaveProperty('editedText');
  expect(editor.diffReview).toBeNull();
});

it.each([true, false])('reverts to the baseline without submitting draft text (edited=%s)', async edited => {
  const base = 'head\nold\ntail\n';
  const current = 'head\nnew\ntail\n';
  const { editor, text, click, replace, decide, post } = await openReview(base, current);
  if (edited) await replace('new', 'draft');
  else { click('下一处修改'); await nextTick(); }
  const [path, body] = await decide('撤销此修改', base);
  expect(path).toBe(`${url}/review/hunk`);
  expect(body).toMatchObject({ action: 'revert', file: filePath, revision: 7, current });
  expect(body).not.toHaveProperty('editedText');
  expect(text()).toBe(base);
  expect(editor.diffReview).toBeNull();
  await desktopFiles.flush(projectId);
  expect(post).toHaveBeenCalledTimes(1);
});

it('keeps a draft pending even if it matches the baseline and retries a failed acceptance', async () => {
  const base = 'head\nold\ntail\n';
  const current = 'head\nnew\ntail\n';
  const { editor, view, replace, click, text, decide, post } = await openReview(base, current);
  await replace('new', 'old');
  expect(text()).toBe(base);
  expect(editor.diffReview.hunks).toHaveLength(1);
  expect(post).not.toHaveBeenCalled();
  post.mockRejectedValueOnce(new Error('写入失败'));
  click('保留此修改');
  view.dispatch({ changes: { from: view.state.doc.line(2).from, insert: 'late' }, userEvent: 'input.type' });
  expect(text()).toBe(base);
  await vi.waitFor(() => {
    expect(post).toHaveBeenCalledTimes(1);
    expect(editor.reviewBusy).toBe(false);
  });
  expect(text()).toBe(base);
  expect(editor.diffReviewSyncing).toBe(false);
  expect(editor.pendingChangesets).toHaveLength(1);
  const [, body] = await decide('保留此修改', base);
  expect(body).toMatchObject({ action: 'accept', current, editedText: 'old\n' });
  expect(post.mock.calls[0][1]).toEqual(body);
  expect(editor.diffReview).toBeNull();
});

it('opens review from Visual mode and respects changes to the project read-only lock', async () => {
  const { editor, view, replace, click, findButton, text } = await openReview('old\n', 'new\n', { viewMode: 'visual' });
  expect(editor.viewMode).toBe('code');
  click('下一处修改');
  await nextTick();
  expect(findButton('保留此修改').disabled).toBe(false);
  editor.readOnly = true;
  await nextTick();
  expect(view.state.readOnly).toBe(true);
  expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
  expect(findButton('保留此修改').disabled).toBe(true);
  expect(findButton('全部应用').disabled).toBe(true);
  editor.readOnly = false;
  await nextTick();
  expect(view.state.readOnly).toBe(false);
  await replace('new', 'draft');
  expect(text()).toBe('draft\n');
});

it('keeps an unsigned review read-only', async () => {
  const { view } = await openReview('old\n', 'new\n', { reviewProof: null });
  expect(view.state.readOnly).toBe(true);
  expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
});

it('isolates review undo history and restores a draft only when reopening its review', async () => {
  const current = 'head\nnew\ntail\n';
  const { editor, view, replace, click, text, post } = await openReview('head\nold\ntail\n', current);
  await replace('new', 'draft');
  expect(undo(view)).toBe(true);
  await nextTick();
  expect(text()).toBe(current);
  expect(redo(view)).toBe(true);
  await nextTick();
  expect(text()).toBe('head\ndraft\ntail\n');
  click('退出审阅');
  await nextTick();
  expect(text()).toBe(current);
  expect(undo(view)).toBe(false);
  expect(loadReviewDrafts(projectId).get(filePath)).toMatchObject({ reviewProof: 'proof-7', edits: { 0: 'draft\n' } });
  await desktopFiles.flush(projectId);
  expect(post).not.toHaveBeenCalled();
  click('审查');
  await vi.waitFor(() => expect(text()).toBe('head\ndraft\ntail\n'));
  expect(editor.diffReviewSyncing).toBe(false);
  expect(desktopFiles.get(projectId, filePath).text).toBe(current);
});

it('retains a stale draft after a 409 and blocks edits and acceptance of the newer snapshot', async () => {
  const base = 'head\nold\ntail\n';
  const current = 'head\nnew\ntail\n';
  const latest = 'head\nexternal\ntail\n';
  const { editor, replace, click, findButton, setSnapshot, text, post, decide } = await openReview(base, current);
  await replace('new', 'draft');
  post.mockImplementationOnce(async () => {
    setSnapshot(latest, base);
    throw Object.assign(new Error('审阅内容已变化'), { status: 409 });
  });
  click('保留此修改');
  await vi.waitFor(() => {
    expect(text()).toBe(latest);
    expect(editor.reviewBusy).toBe(false);
  });
  expect(editor.reviewDrafts.get(filePath)).toMatchObject({ stale: true, edits: { 0: 'draft\n' } });
  expect(findButton('保留此修改').disabled).toBe(true);
  expect(findButton('全部应用').disabled).toBe(true);
  expect(findButton('全部撤销').disabled).toBe(true);
  await replace('external', 'overwrite');
  expect(text()).toBe(latest);
  await desktopFiles.flush(projectId);
  expect(post).toHaveBeenCalledTimes(1);
  click('清除旧草稿');
  await vi.waitFor(() => expect(editor.reviewDrafts.has(filePath)).toBe(false));
  await replace('external', 'fresh');
  const [, body] = await decide('保留此修改', 'head\nfresh\ntail\n');
  expect(body).toMatchObject({ revision: 8, current: latest, reviewProof: 'proof-8', editedText: 'fresh\n' });
});

it('keeps other drafts when accepting an added line after an expanded replacement', async () => {
  const base = 'head\nold\nmiddle\ntail\n';
  const current = 'head\nnew\nmiddle\nadded\ntail\n';
  const { editor, view, replace, text, decide } = await openReview(base, current);
  await replace('new', 'one\ntwo');
  expect(editor.diffReview.hunkIdx).toBe(0);
  expectCurrent(view, ['old'], ['one', 'two']);
  // A document transaction alone must select the hunk it edits.
  const { from, to } = view.state.doc.line(5);
  view.dispatch({ changes: { from, to, insert: 'polished' }, userEvent: 'input.type' });
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(1);
  expectCurrent(view, [], ['polished']);
  const updated = 'head\nnew\nmiddle\npolished\ntail\n';
  const [, body] = await decide('保留此修改', updated, 'head\nold\nmiddle\npolished\ntail\n');
  expect(body).toMatchObject({ action: 'accept', current, editedText: 'polished\n',
    baseFrom: 4, baseTo: 3, docFrom: 4, docTo: 4 });
  expect(text()).toBe('head\none\ntwo\nmiddle\npolished\ntail\n');
  expect(editor.diffReviewSyncing).toBe(false);
  expect(editor.diffReview.hunks).toHaveLength(1);
  expectCurrent(view, ['old'], ['one', 'two']);
  const [, remaining] = await decide('保留此修改', text());
  expect(remaining).toMatchObject({ action: 'accept', current: updated, revision: 8, editedText: 'one\ntwo\n' });
  expect(editor.diffReview).toBeNull();
  expectCurrent(view, [], []);
});

it.each(['accept', 'revert'])('submits edits only when keeping all pending changes (action=%s)', async action => {
  const base = 'head\nold\nmiddle\n';
  const current = 'head\nnew\nmiddle\nadded';
  const { editor, replace, click, text, decide, post } = await openReview(base, current);
  await replace('new', 'one\ntwo');
  await replace('added', 'last');
  click('上一处修改');
  await nextTick();
  expect(text()).toBe('head\none\ntwo\nmiddle\nlast');
  expect(post).not.toHaveBeenCalled();
  const accepted = action === 'accept';
  const expected = accepted ? text() : base;
  const [path, body] = await decide(accepted ? '全部应用' : '全部撤销', expected);
  expect(useUiStore(pinia).confirm).toHaveBeenCalledTimes(accepted ? 0 : 1);
  expect(path).toBe(`${url}/review/resolve-batch`);
  expect(body).toMatchObject({ action, files: [{ filePath, revision: 7, current }] });
  if (accepted) {
    expect(body.files[0].reviewProof).toBe('proof-7');
    expect(body.files[0].edits).toMatchObject([
      { baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 2, editedText: 'one\ntwo\n' },
      { baseFrom: 4, baseTo: 3, docFrom: 4, docTo: 4, editedText: 'last' },
    ]);
  } else expect(body.files[0]).not.toHaveProperty('edits');
  expect(text()).toBe(expected);
  expect(editor.diffReview).toBeNull();
  await desktopFiles.flush(projectId);
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  ['active', null], ['closed', null], ['discard', null],
  ['active', 'CoreLatex MCP'], ['closed', 'CoreLatex MCP'], ['discard', 'CoreLatex MCP'],
])('uses only signed inline edits in a staged batch (%s, source=%s)', async (scenario, externalAgent) => {
  const base = 'before\n', current = 'after\n';
  const { editor, replace, text, decide, post } = await openReview(base, current, { staged: true, externalAgent });
  await replace('after', 'final');
  if (scenario === 'closed') {
    editor.closeDiffReview();
    await nextTick();
    expect(text()).toBe(base);
  }
  const accept = scenario !== 'discard', expected = accept ? 'final\n' : base;
  const [, body] = await decide(accept ? '全部应用' : '全部撤销', expected);
  expect(body.files).toEqual([]);
  expect(body.proposals).toEqual([{ id: proposalId, filePath, expectedRevision: 0, ...(accept && {
    current, revision: 7, reviewProof: 'proof-7',
    edits: [{ baseFrom: 1, baseTo: 1, docFrom: 1, docTo: 1, editedText: 'final\n' }],
  }) }]);
  expect(editor.reviewDrafts.size).toBe(0);
  expect(editor.diffReview).toBeNull();
  expect(text()).toBe(expected);
  expect(post).toHaveBeenCalledTimes(1);
});

it('blocks batch approval after the MCP baseline changes while reading a hand-edited draft', async () => {
  const { editor, replace, post, setSnapshot } = await openReview('before\n', 'after\n', { staged: true });
  await replace('after', 'mine');
  setSnapshot('after\n', 'edited\n');
  await expect(editor.resolvePendingChangesets('accept')).rejects.toThrow('已变化');
  expect(post).not.toHaveBeenCalled();
  expect(editor.reviewDrafts.get(filePath).edits).toEqual({ 0: 'mine\n' });
});

it.each(['open', 'closed'])('preserves a hand edit across MCP rounds with the review %s', async state => {
  const { editor, replace, click, findButton, publishRound, text, view, post } =
    await openReview('before\n', 'after\n', { staged: true });
  await replace('after', 'mine');
  if (state === 'closed') click('退出审阅');
  await publishRound(); // Only another file changed.
  expect(editor.reviewDrafts.get(filePath).stale).toBeFalsy();
  expect(text()).toBe(state === 'open' ? 'mine\n' : 'before\n');
  await publishRound('second round\n');
  const saved = { proposalId, revision: 7, reviewProof: 'proof-7', stale: true, edits: { 0: 'mine\n' } };
  expect(editor.reviewDrafts.get(filePath)).toMatchObject(saved);
  expect(loadReviewDrafts(projectId).get(filePath)).toMatchObject(saved);
  expect(findButton('下载草稿')).toBeTruthy();
  expect(findButton('全部应用').disabled).toBe(true);
  expect(findButton('全部撤销').disabled).toBe(true);
  expect(await editor.resolvePendingChangesets('revert')).toBe(false);
  if (state === 'closed') {
    expect(editor.diffReview).toBeNull();
    expect(text()).toBe('before\n');
    click('审查');
  }
  await vi.waitFor(() => expect(text()).toBe('second round\n'));
  expect(view.state.readOnly).toBe(true);
  expect(findButton('保留此修改').disabled).toBe(true);
  await desktopFiles.flush(projectId);
  expect(desktopFiles.get(projectId, filePath)).toMatchObject({ text: 'before\n', dirty: false });
  expect(post).not.toHaveBeenCalled();
});

it('locks decisions until the latest MCP round loads and ignores an older, slower response', async () => {
  const { editor, findButton, publishRound, text, view, post } = await openReview('base\n', 'first\n', { staged: true });
  const slow = Promise.withResolvers();
  const read = api.get.getMockImplementation();
  let next = true;
  api.get.mockImplementation(path => {
    if (next && path.includes('/review/base?')) { next = false; return slow.promise; }
    return read(path);
  });
  const original = editor.diffReview;
  await publishRound('second\n');
  expect(editor.diffReviewSyncing).toBe(true);
  expect(view.state.readOnly).toBe(true);
  expect(findButton('保留此修改').disabled).toBe(true);
  expect(findButton('全部应用').disabled).toBe(true);
  expect(await editor.resolvePendingChangesets('revert')).toBe(false);
  await publishRound('third\n');
  await vi.waitFor(() => expect(text()).toBe('third\n'));
  slow.resolve({ proposalId, revision: 8, reviewProof: 'proof-8', base: 'base\n', current: 'second\n', pending: true });
  await slow.promise;
  await nextTick();
  expect(editor.diffReview).toBe(original);
  expect(editor.diffReview).toMatchObject({ revision: 9, reviewProof: 'proof-9', hunkIdx: -1, stale: false });
  expect(text()).toBe('third\n');
  expectCurrent(view, [], []);
  expect(view.state.readOnly).toBe(false);
  expect(post).not.toHaveBeenCalled();
});

it('does not revive a closed draft if MCP withdraws its proposal while a preview is reading it', async () => {
  const { editor, replace, click, post } = await openReview('base\n', 'first\n', { staged: true });
  await replace('first', 'mine');
  click('退出审阅');
  await nextTick();
  const slow = Promise.withResolvers();
  api.get.mockReturnValueOnce(slow.promise);
  const preview = editor.compileProject();
  editor._applyPendingChangesets([]);
  slow.resolve({ proposalId, revision: 7, reviewProof: 'proof-7', base: 'base\n', current: 'first\n', pending: true });
  await expect(preview).rejects.toThrow('已变化');
  expect(loadReviewDrafts(projectId).get(filePath)).toMatchObject({ stale: true, edits: { 0: 'mine\n' } });
  expect(post).not.toHaveBeenCalled();
});

it.each([null, 'CoreLatex MCP'])('accepts one edited hunk, keeps the other draft staged and rejects it (source=%s)', async externalAgent => {
  const base = 'head\r\nold A\r\nmiddle\r\nold B\r\ntail\r\n';
  const current = base.replace('old A', 'new A').replace('old B', 'new B');
  const { editor, view, text, replace, decide, post, root } = await openReview(base, current, { staged: true, externalAgent });
  const file = desktopFiles.get(projectId, filePath);
  expect(editor.diffReview).toMatchObject({ applied: false, proposalId, hunkIdx: 0, waitingForRoom: false });
  expectCurrent(view, ['old A\r'], ['new A\r']);
  expect(text()).toBe(current);
  await replace('head', 'not editable');
  expect(text()).toBe(current);
  await replace('new B', 'later');
  await replace('new A', 'first\nsecond');
  await desktopFiles.flushAll();
  expect(text()).toBe('head\r\nfirst\r\nsecond\r\nmiddle\r\nlater\r\ntail\r\n');
  expect(file).toMatchObject({ text: base, dirty: false });
  expect(post).not.toHaveBeenCalled();

  const nextBase = base.replace('old A', 'first\r\nsecond');
  const nextCurrent = nextBase.replace('old B', 'new B');
  const [path, body] = await decide('保留此修改', nextCurrent, nextBase);
  expect(path).toBe(`${url}/review/hunk`);
  expect(body).toMatchObject({ proposalId, file: filePath, action: 'accept', revision: 7, reviewProof: 'proof-7',
    base, current, baseFrom: 2, baseTo: 2, docFrom: 2, docTo: 2, editedText: 'first\r\nsecond\r\n' });
  expect(file).toMatchObject({ text: nextBase, dirty: false });
  expect(editor.diffReviewSyncing).toBe(false);
  expect(editor.diffReview.hunks).toHaveLength(1);
  expect(editor.reviewDrafts.get(filePath).edits).toEqual({ 0: 'later\r\n' });
  expectCurrent(view, ['old B\r'], ['later\r']);
  expect(text()).toBe(nextCurrent.replace('new B', 'later'));
  expect(root.textContent).toContain('部分已保留');
  expect(editor.reviewCompileRequested).toBe(false);
  await editor.loadPendingChangesets({ notifyProposals: true });
  expect(editor.lastSubmittedProposalSeq).toBe(0);

  const [, rejected] = await decide('撤销此修改', nextBase);
  expect(rejected).toMatchObject({ proposalId, action: 'revert', revision: 8, reviewProof: 'proof-8',
    base: nextBase, current: nextCurrent, baseFrom: 5, baseTo: 5, docFrom: 5, docTo: 5 });
  expect(rejected).not.toHaveProperty('editedText');
  expect(editor.diffReview).toBeNull();
  expect(editor.reviewCompileRequested).toBe(true);
  expect(text()).toBe(nextBase);
  expect(undo(view)).toBe(false);
  await desktopFiles.flushAll();
  expect(post).toHaveBeenCalledTimes(2);
});

it('restores only disk text after switching tabs and leaving a staged MCP review', async () => {
  const base = 'head\nold\n';
  const { editor, view, replace, click, findButton, root, post } = await openReview(base, 'head\nnew\n', { staged: true });
  await replace('new', 'draft');
  editor.openFile(otherPath);
  await vi.waitFor(() => expect(editorRuntime.filePath).toBe(otherPath));
  expect(editorRuntime.getDocText()).toBe('other\n');
  expect(findButton('保留此修改').disabled).toBe(true);
  editor.openFile(filePath);
  await nextTick();
  expect(editorRuntime.view).toBe(view);
  expect(editorRuntime.getDocText()).toBe('head\ndraft\n');
  editor.viewMode = 'visual';
  await nextTick();
  expect(editorRuntime.view).toBeNull();
  expect(desktopFiles.get(projectId, filePath)).toBeUndefined();
  editor.viewMode = 'code';
  await vi.waitFor(() => expect(root.querySelector('.cm-diff-add')).toBeTruthy());
  expect(editorRuntime.getDocText()).toBe('head\ndraft\n');
  click('退出审阅');
  await nextTick();
  expect(editorRuntime.getDocText()).toBe(base);
  expect(undo(editorRuntime.view)).toBe(false);
  await desktopFiles.flushAll();
  expect(post).not.toHaveBeenCalled();
  expect(desktopFiles.get(projectId, filePath)).toMatchObject({ dirty: false, text: base });
  editorRuntime.view.dispatch({ changes: { from: 0, insert: 'normal ' }, userEvent: 'input.type' });
  await desktopFiles.flushAll();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0][0]).toBe(`${url}/files`);
  expect(post.mock.calls[0][1]).toMatchObject({ content: 'normal ' + base, expectedRevision: 'disk-7' });
});

it('locks a staged review on a conflicting disk refresh and restores the external change on exit', async () => {
  const { editor, view, text, replace, click, findButton, post } = await openReview('old\n', 'new\n', { staged: true });
  await replace('new', 'draft');
  api.raw.mockResolvedValueOnce(new Response('external\n', { headers: { 'X-File-Revision': 'external' } }));
  await desktopFiles.refresh(projectId, filePath);
  await nextTick();
  expect(editor.diffReviewSyncing).toBe(true);
  expect(view.state.readOnly).toBe(true);
  expect(findButton('保留此修改').disabled).toBe(true);
  await replace('draft', 'overwrite');
  expect(text()).toBe('draft\n');
  click('退出审阅');
  await nextTick();
  expect(text()).toBe('external\n');
  await desktopFiles.flushAll();
  expect(post).not.toHaveBeenCalled();
});

it('closes the tab and refreshes the tree when the last hunk reverts an applied creation', async () => {
  const { editor, post } = await openReview('', 'new\n');
  editor.gotoDiffHunk(0);
  post.mockResolvedValueOnce({ filePath, pending: false, deleted: true, current: '', base: '', resolved: true, changesets: [] });
  const tree = vi.spyOn(editor, 'loadTree').mockResolvedValue();
  expect(await editor.revertCurrentHunk()).toBe(true);
  expect(tree).toHaveBeenCalledOnce();
  expect(editor.openFiles).not.toContain(filePath);
  expect(editor.diffReview).toBeNull();
  expect(desktopFiles.get(projectId, filePath)).toBeUndefined();
});

it.each(['exit', 'close', 'revert'])('drops a virtual MCP tab without creating a file on %s', async action => {
  const { editor, root, replace, click, decide, post } = await openReview('', 'new\n', { staged: true, missing: true });
  await replace('new', 'draft');
  const file = desktopFiles.get(projectId, filePath);
  expect(file).toMatchObject({ missing: true, revision: null, text: '', dirty: false });
  editor.saveViewState();
  expect(editor.restoreViewState()).toMatchObject({ file: otherPath, openFiles: [otherPath] });
  await desktopFiles.flushAll();
  expect(post).not.toHaveBeenCalled();
  if (action === 'exit') click('退出审阅');
  else if (action === 'close') root.querySelector(`[aria-label="关闭 ${filePath}"]`).click();
  else {
    const [path, body] = await decide('撤销此修改', '', '', true);
    expect(path).toBe(`${url}/review/hunk`);
    expect(body).toMatchObject({ proposalId, action: 'revert', base: '', current: 'new\n' });
    expect(body).not.toHaveProperty('editedText');
  }
  await vi.waitFor(() => expect(editorRuntime.filePath).toBe(otherPath));
  expect(editor.diffReview).toBeNull();
  expect(editor.openFiles).toEqual([otherPath]);
  expect(desktopFiles.get(projectId, filePath)).toBeUndefined();
  await desktopFiles.flushAll();
  expect(post).toHaveBeenCalledTimes(action === 'revert' ? 1 : 0);
});

it('locks a proposed creation when an external program creates even an empty file', async () => {
  const { editor, view, findButton, post } = await openReview('', 'new\n', { staged: true, missing: true });
  api.raw.mockResolvedValueOnce(new Response('', { headers: { 'X-File-Revision': 'external' } }));
  await desktopFiles.refresh(projectId, filePath);
  await nextTick();
  expect(editor.diffReviewSyncing).toBe(true);
  expect(view.state.readOnly).toBe(true);
  expect(findButton('保留此修改').disabled).toBe(true);
  expect(post).not.toHaveBeenCalled();
});

it('reopens a newly accepted file when the initial disk refresh fails', async () => {
  const { decide, post } = await openReview('', 'new\n', { staged: true, missing: true });
  api.raw.mockRejectedValueOnce(new Error('读取失败'));
  await decide('保留此修改', 'new\n');
  await vi.waitFor(() => expect(editorRuntime.getDocText()).toBe('new\n'));
  expect(desktopFiles.get(projectId, filePath)).toMatchObject({ text: 'new\n', revision: 'disk-8' });
  expect(editorRuntime.view.state.readOnly).toBe(false);
  expect(post).toHaveBeenCalledTimes(1);
});

it('promotes a new MCP file to a normal editable tab only after a successful keep and disk refresh', async () => {
  const { editor, view, text, replace, decide, post } = await openReview('', 'new\n', { staged: true, missing: true });
  await replace('new', 'created');
  await desktopFiles.flushAll();
  expect(post).not.toHaveBeenCalled();
  const [path, body] = await decide('保留此修改', 'created\n');
  expect(path).toBe(`${url}/review/hunk`);
  expect(body).toMatchObject({ proposalId, action: 'accept', base: '', current: 'new\n', editedText: 'created\n' });
  expect(editor.diffReview).toBeNull();
  expect(editor.activeFile).toBe(filePath);
  expect(editor.tree).toContainEqual({ path: filePath });
  expect(desktopFiles.get(projectId, filePath)).toMatchObject({ missing: false, text: 'created\n', revision: 'disk-8' });
  expect(text()).toBe('created\n');
  expect(view.state.readOnly).toBe(false);
  expect(undo(view)).toBe(false);
  view.dispatch({ changes: { from: 0, insert: 'normal ' }, userEvent: 'input.type' });
  await desktopFiles.flushAll();
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1][0]).toBe(`${url}/files`);
  expect(post.mock.calls[1][1]).toMatchObject({ content: 'normal created\n', expectedRevision: 'disk-8' });
});
