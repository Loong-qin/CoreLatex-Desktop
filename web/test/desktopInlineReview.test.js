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
const url = `/api/projects/${projectId}`;
let app, pinia;
afterEach(() => {
  app?.unmount();
  disposePinia(pinia);
  vi.restoreAllMocks();
  localStorage.clear();
});

async function openReview(base, current, { reviewProof = 'proof-7', viewMode = 'code' } = {}) {
  // CodeMirror measures the selection even though jsdom has no layout engine.
  vi.spyOn(document, 'createRange').mockImplementation(() => Object.assign(new Range(), {
    getClientRects: () => [], getBoundingClientRect: () => new DOMRect(),
  }));
  pinia = createPinia();
  const editor = useEditorStore(pinia);
  const ui = useUiStore(pinia);
  vi.spyOn(ui, 'toast').mockImplementation(() => {});
  vi.spyOn(ui, 'confirm').mockResolvedValue(true);
  const pending = [{ id: 1, status: 'pending', applied: true, files: [{ filePath, status: 'pending' }] }];
  let snapshot = { base, current, pending: true, revision: 7, reviewProof };
  vi.spyOn(api, 'raw').mockImplementation(async () => new Response(snapshot.current, {
    headers: { 'X-File-Revision': `disk-${snapshot.revision}` },
  }));
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === `${url}/review/base?file=${filePath}`) return { ...snapshot };
    if (path === `${url}/changesets?status=pending`) return { changesets: snapshot.pending ? pending : [] };
    if (path === `${url}/tree?excludeWorkspace=1`) return { tree: [{ path: filePath }] };
    throw new Error(`Unexpected GET ${path}`);
  });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ ok: true, revision: 'saved' });
  editor.projectId = projectId;
  editor.pendingChangesets = pending;
  editor.viewMode = viewMode;
  editor.openFile(filePath);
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
  function setSnapshot(nextCurrent, nextBase = nextCurrent) {
    const revision = snapshot.revision + 1;
    snapshot = { current: nextCurrent, base: nextBase, pending: nextBase !== nextCurrent,
      revision, reviewProof: `proof-${revision}` };
  }
  async function decide(label, nextCurrent, nextBase) {
    const before = post.mock.calls.length;
    post.mockImplementationOnce(async path => {
      setSnapshot(nextCurrent, nextBase);
      const changesets = snapshot.pending ? pending : [];
      const result = { ...snapshot, filePath, resolved: true };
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
  return { editor, view, root, text, click, findButton, replace, setSnapshot, decide, post };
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

it('moves the current outline between replacement, deletion and addition without marking context lines', async () => {
  const base = 'head\nold\nmiddle\nremoved\ntail\n';
  const current = 'head\nnew\nmiddle\ntail\ninserted\n';
  const { view, click, text, post } = await openReview(base, current);
  expectCurrent(view, [], []);
  click('下一处修改');
  await nextTick();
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
  expect(text()).toBe(current);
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
