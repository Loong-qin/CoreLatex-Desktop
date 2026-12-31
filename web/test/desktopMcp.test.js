// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import { api } from '../src/api.js';
import { desktopFiles } from '../src/lib/desktopFiles.js';
import { PROJECT_CONTEXT } from '../src/lib/projectContext.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import DesktopMcp from '../src/components/editor/DesktopMcp.vue';
import PdfPanel from '../src/components/editor/PdfPanel.vue';
import ChangesetBar from '../src/components/editor/ChangesetBar.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));
vi.mock('../src/lib/pdfDocument.js', () => ({
  loadPdf: async () => ({ numPages: 2, getPage: async () => ({ getViewport: () => ({ width: 640, height: 900 }) }) }),
  renderPage: async () => ({ task: { promise: Promise.resolve() } }),
}));

const base = '/api/projects/abc';
const endpoint = base + '/desktop-mcp';
const followEndpoint = endpoint + '?scope=follow';
const disabled = { enabled: false, mode: null, active: false, revision: 0 };
const noFollow = { enabled: false, mode: null, active: false, lockedProjects: [] };
const grant = mode => ({ enabled: true, mode, active: false, revision: 0 });
const manualProposal = {
  id: 9, status: 'pending', applied: false, manualOnly: true, proposalRevision: 3,
  files: [{ filePath: 'main.tex', status: 'pending', applied: false, adds: 1, dels: 1 }],
};
const proposal = { ...manualProposal, externalAgent: 'CoreLatex MCP' };
const button = (label, scope = document) => [...scope.querySelectorAll('button')].find(b => b.textContent.trim() === label);
const wait = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick(); };
const click = async (label, scope) => {
  const target = button(label, scope);
  expect(target?.disabled, label).toBe(false);
  target.click();
  await wait();
};
async function select(value) {
  const input = document.querySelector('input[value="' + value + '"]');
  input.click();
  await nextTick();
  expect(input.checked).toBe(true);
}
let app, pinia, root, editor, status, pending, get, post, copy, flush;
function mount(component = DesktopMcp, props) {
  app = createApp(component, props).use(pinia).use(ElementPlus);
  app.mount(root);
}
beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
  pinia = createPinia();
  editor = useEditorStore(pinia);
  editor.projectId = 'abc';
  editor.project = { publicId: 'abc', name: '论文' };
  status = { ...disabled, follow: noFollow };
  pending = [];
  vi.spyOn(useUiStore(pinia), 'toast').mockImplementation(() => {});
  vi.spyOn(useUiStore(pinia), 'confirm').mockResolvedValue(true);
  copy = vi.fn().mockResolvedValue();
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: copy } });
  flush = vi.spyOn(desktopFiles, 'flush').mockResolvedValue();
  get = vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === endpoint) return status;
    if (path === base + '/changesets?status=pending') return { changesets: pending };
    if (path === base + '/tree?excludeWorkspace=1') return { tree: [{ path: 'main.tex' }] };
    if (path === base + '/changesets/9/diff?file=main.tex') {
      return { before: 'old', after: 'new', proposalRevision: 3, reviewedContentHash: 'snapshot', manualOnly: true };
    }
    if (path.startsWith(base + '/changesets/9/diff?file=')) {
      const filePath = decodeURIComponent(path.split('?file=')[1]);
      const file = pending[0]?.files.find(f => f.filePath === filePath);
      if (file?.fileReview) return { ...file, proposalRevision: pending[0].proposalRevision, reviewedContentHash: 'snapshot', manualOnly: true };
    }
    throw new Error(path);
  });
  post = vi.spyOn(api, 'post').mockImplementation(async (path, { mode }) => {
    if (path !== endpoint && path !== followEndpoint) throw new Error(path);
    const follow = path === followEndpoint;
    if (follow) status = { ...status, follow: { ...noFollow, enabled: true, mode } };
    else status = { ...status, ...grant(mode) };
    const token = (follow ? 'auto-' : 'secret-') + mode;
    const server = { command: 'node', args: ['plugin.mjs'], env: { CORELATEX_MCP_TOKEN: token } };
    return { ...status, config: { mcpServers: { corelatex: server } } };
  });
  vi.spyOn(api, 'del').mockImplementation(async path => {
    status = path === followEndpoint ? { ...status, follow: noFollow } : { ...status, ...disabled };
    return status;
  });
});
afterEach(() => {
  app.unmount();
  root.remove();
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

it('exposes only the page of the visible current preview and drops the reader on unmount', async () => {
  const context = { editor, projectId: 'abc', active: ref(true) };
  const mounted = ref(true);
  class Observer { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal('ResizeObserver', Observer);
  vi.stubGlobal('IntersectionObserver', Observer);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('PDF')).mockReturnValueOnce(new Promise(() => {})));
  editor.compile.pdfUrl = base + '/compile/output.pdf';
  app = createApp(() => mounted.value && h(PdfPanel)).use(pinia).provide(PROJECT_CONTEXT, context);
  app.mount(root);
  expect(context.getVisiblePdfPage()).toBeNull();
  await wait();
  expect(context.getVisiblePdfPage()).toBe(1);
  root.querySelector('[aria-label="下一页"]').click();
  expect(context.getVisiblePdfPage()).toBe(2);
  editor.rightTab = 'info';
  expect(context.getVisiblePdfPage()).toBeNull();
  editor.rightTab = 'pdf';
  await wait();
  expect(context.getVisiblePdfPage()).toBe(2);
  editor.pdfStamp++;
  expect(context.getVisiblePdfPage()).toBeNull();
  await wait();
  expect(context.getVisiblePdfPage()).toBeNull();
  mounted.value = false;
  await nextTick();
  expect(context.getVisiblePdfPage).toBeUndefined();
});

it('copies the external command for the granted scope without including the credential or making a request', async () => {
  mount();
  await click('MCP 插件');
  await click('接入与示例');
  await select('repair');
  await click('复制示例');
  expect(copy.mock.calls.at(-1)[0]).toMatch(/^用 CoreLatex .*修复/);
  const help = document.getElementById(button('接入与示例').getAttribute('aria-controls'));
  expect(help.textContent).toContain('$corelatex');
  expect(help.textContent).toContain('支持斜杠指令的客户端可用 /corelatex');
  document.querySelector('input[name=mcp-extended]').click();
  await nextTick();
  await click('复制示例');
  expect(copy.mock.calls.at(-1)[0]).toContain('当前选区');
  expect(post).not.toHaveBeenCalled();
  await select('project');
  await click('授权并生成配置');
  await click('复制示例');
  expect(copy.mock.calls.at(-1)[0]).toMatch(/^用 CoreLatex .*诊断/);
  expect(JSON.stringify(copy.mock.calls)).not.toContain('secret-read');
  expect(post).toHaveBeenCalledOnce();
});

it('withholds the private configuration when a legacy service ignores project management', async () => {
  mount();
  await click('MCP 插件');
  const box = document.querySelector('input[name=mcp-manage-projects]');
  expect(box.checked).toBe(false);
  box.click();
  await click('接入与示例');
  await click('复制示例');
  expect(copy.mock.calls.at(-1)[0]).toContain('导出已保存的项目 ZIP');
  await click('开启自动跟随');
  expect(post).toHaveBeenCalledWith(followEndpoint, { mode: 'read', manageProjects: true }, expect.anything());
  expect(document.body.textContent).toContain('授权与所选权限不符');
  expect(button('复制 MCP 配置')).toBeUndefined();
  expect(document.body.innerHTML).not.toContain('auto-read');
  expect(box.checked).toBe(false);
});

it('flushes the project before granting read access, copies only on request, rotates and revokes', async () => {
  mount();
  await click('MCP 插件');
  await select('project');
  expect(document.querySelector('input[value=read]').checked).toBe(true);
  await click('接入与示例');
  await click('复制地址');
  expect(copy).toHaveBeenCalledWith('https://github.com/Loong-qin/CoreLatex-MCP');
  let saved;
  flush.mockReturnValueOnce(new Promise(resolve => { saved = resolve; }));
  await click('授权并生成配置');
  expect(flush).toHaveBeenCalledWith('abc');
  expect(post).not.toHaveBeenCalled();
  saved();
  await wait();
  expect(post).toHaveBeenCalledWith(endpoint, { mode: 'read' }, expect.objectContaining({ cache: 'no-store' }));
  expect(document.body.innerHTML).not.toContain('secret-read');
  expect(copy).toHaveBeenCalledTimes(1);
  await click('复制 MCP 配置');
  expect(JSON.parse(copy.mock.calls.at(-1)[0]).mcpServers.corelatex.env.CORELATEX_MCP_TOKEN).toBe('secret-read');
  expect(JSON.stringify([pinia.state.value, localStorage, sessionStorage])).not.toContain('secret-read');
  await click('关闭');
  await click('MCP 插件');
  expect(button('复制 MCP 配置')).toBeUndefined();
  document.querySelector('input[value=repair]').click();
  await nextTick();
  expect(document.body.textContent).toContain('合并更改');
  expect(document.body.textContent).toContain('点「编译」预览待审稿');
  await click('更新授权');
  expect(post).toHaveBeenLastCalledWith(endpoint, { mode: 'repair' }, expect.anything());
  copy.mockRejectedValueOnce(new Error('Clipboard unavailable'));
  await click('复制 MCP 配置');
  const field = document.querySelector('textarea');
  expect(field.value).toContain('secret-repair');
  await click('撤销授权');
  expect(api.del).toHaveBeenCalledWith(endpoint);
  expect(field.value).toBe('');
  expect(button('复制 MCP 配置')).toBeUndefined();
  expect(button('授权并生成配置')).toBeTruthy();
});

it('never issues a grant on save failure or exposes a late key after closing', async () => {
  mount();
  await click('MCP 插件');
  await select('project');
  flush.mockRejectedValueOnce(new Error('保存失败'));
  await click('授权并生成配置');
  expect(document.body.textContent).toContain('保存失败');
  expect(post).not.toHaveBeenCalled();
  let release;
  post.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await click('授权并生成配置');
  await click('关闭');
  status = { ...grant('read'), follow: noFollow };
  release({ ...status, config: { mcpServers: { corelatex: { env: { token: 'late' } } } } });
  await wait();
  await click('MCP 插件');
  expect(button('重置配置')).toBeTruthy();
  expect(button('复制 MCP 配置')).toBeUndefined();
  expect(copy).not.toHaveBeenCalled();
});

it('defaults to automatic read access and rotates and revokes it independently of an existing project grant', async () => {
  status = { ...grant('repair'), active: true, follow: noFollow };
  mount();
  await click('MCP 插件');
  expect(document.querySelector('input[value=follow]').checked).toBe(true);
  expect(document.querySelector('input[value=read]').checked).toBe(true);
  expect(document.body.textContent).toContain('同一 Windows 账户');
  expect(document.body.textContent).toContain('无需复制配置');
  expect(root.querySelector('.mcp-trigger').title).toContain('仅此项目 · 修复 · 已连接');
  await click('开启自动跟随');
  expect(flush).toHaveBeenCalledWith('abc');
  expect(post).toHaveBeenCalledWith(followEndpoint, { mode: 'read' }, expect.objectContaining({ cache: 'no-store' }));
  expect(copy).not.toHaveBeenCalled();
  expect(document.body.innerHTML).not.toContain('auto-read');
  expect(JSON.stringify([pinia.state.value, localStorage, sessionStorage])).not.toContain('auto-read');
  await click('复制 MCP 配置');
  expect(JSON.parse(copy.mock.calls.at(-1)[0]).mcpServers.corelatex.env.CORELATEX_MCP_TOKEN).toBe('auto-read');
  await select('repair');
  await click('更新授权');
  expect(post).toHaveBeenLastCalledWith(followEndpoint, { mode: 'repair' }, expect.anything());
  copy.mockRejectedValueOnce(new Error('Unavailable'));
  await click('复制 MCP 配置');
  const field = document.querySelector('textarea');
  expect(field.value).toContain('auto-repair');
  await select('project');
  expect(field.value).toBe('');
  expect(button('复制 MCP 配置')).toBeUndefined();
  expect(document.querySelector('input[value=repair]').checked).toBe(true);
  await select('follow');
  expect(button('复制 MCP 配置')).toBeUndefined();
  await click('撤销自动跟随');
  expect(api.del).toHaveBeenCalledWith(followEndpoint);
  expect(button('开启自动跟随')).toBeTruthy();
  expect(root.querySelector('.mcp-trigger').title).toContain('仅此项目 · 修复 · 已连接');
  expect(root.querySelector('.connected')).toBeTruthy();
});

it('displays all locked projects and leaves the live follow connection alone when a fixed grant changes', async () => {
  status.follow = { enabled: true, mode: 'repair', active: true, lockedProjects: ['旧项目', '另一篇论文'] };
  mount();
  await click('MCP 插件');
  expect(document.querySelector('.target .project').textContent).toBe('论文');
  expect(document.querySelector('.locked').textContent).toContain('旧项目、另一篇论文');
  expect(document.querySelector('input[value=repair]').checked).toBe(true);
  await select('project');
  expect(document.querySelector('input[value=read]').checked).toBe(true);
  await click('授权并生成配置');
  expect(post).toHaveBeenCalledWith(endpoint, { mode: 'read' }, expect.anything());
  await click('撤销授权');
  expect(api.del).toHaveBeenCalledWith(endpoint);
  expect(root.querySelector('.mcp-trigger').title).toContain('自动跟随 · 修复 · 已连接');
  expect(document.querySelector('.locked').textContent).toContain('旧项目');
  await select('follow');
  expect(document.querySelector('input[value=repair]').checked).toBe(true);
});

it('never posts automatic credentials to a legacy service that cannot distinguish the two scopes', async () => {
  status = disabled;
  mount();
  await click('MCP 插件');
  expect(document.querySelector('input[value=follow]').disabled).toBe(true);
  expect(document.querySelector('input[value=project]').checked).toBe(true);
  expect(button('开启自动跟随')).toBeUndefined();
  await click('授权并生成配置');
  expect(post).toHaveBeenCalledWith(endpoint, { mode: 'read' }, expect.anything());
});

const repairGrant = scope => scope === 'follow'
  ? { ...disabled, follow: { ...noFollow, enabled: true, mode: 'repair' } }
  : { ...grant('repair'), follow: noFollow };

const reviewPath = base + '/review/base?file=main.tex&proposalId=9';
const snapshot = { proposalId: 9, revision: 0, pending: true, base: 'old', current: 'new', reviewProof: 'signed' };

it.each(['SSE', 'upsert', 'poll'])('follows the same staged review across agent rounds and completion (%s)', async source => {
  const read = get.getMockImplementation();
  get.mockImplementation(path => {
    if (path !== reviewPath) return read(path);
    const revision = pending[0].files[0].reviewRevision;
    return { ...snapshot, revision, current: 'round ' + revision, reviewProof: 'proof-' + revision };
  });
  editor.openFile('main.tex');
  mount(ChangesetBar);
  const publish = async cs => {
    pending = cs.status === 'pending' ? [cs] : [];
    if (source === 'upsert') editor.upsertChangeset(cs);
    else if (source === 'SSE') await editor.reconcileChangeset(manualProposal); // Persisted event may describe an older round.
    else await editor.loadPendingChangesets({ notifyProposals: true });
    await wait();
  };
  await publish({ ...manualProposal, files: [{ ...manualProposal.files[0], reviewRevision: 0 }] });
  const review = editor.diffReview;
  expect(review).toMatchObject({ applied: false, proposalId: 9, current: 'round 0', hunkIdx: -1 });
  expect(root.querySelector('.agent-source')).toBeNull();
  expect(button('审查提案')).toBeUndefined();
  expect(await editor.applyProposalForReview([9], 'main.tex')).toBe(false);
  editor.compile.pdfReviewPreview = true;
  const updated = { ...proposal, proposalRevision: 4, files: [{ ...proposal.files[0], reviewRevision: 1, partiallyAccepted: true }] };
  await publish(updated);
  expect(editor.diffReview).toBe(review);
  expect(review).toMatchObject({ current: 'round 1', reviewProof: 'proof-1', hunkIdx: -1 });
  expect(root.textContent).toContain('部分已保留');
  expect(editor.reviewCompileRequested).toBe(true);
  editor.reviewCompileRequested = false;
  editor.closeDiffReview();
  await editor.loadPendingChangesets({ notifyProposals: true });
  await editor.reconcileChangeset(updated);
  expect(editor.diffReview).toBeNull();
  expect(editor.lastSubmittedProposalSeq).toBe(2);
  expect(editor.reviewCompileRequested).toBe(false);
  await publish({ ...manualProposal, proposalRevision: 5, files: [{ ...manualProposal.files[0], reviewRevision: 2 }] });
  expect(editor.diffReview).toMatchObject({ current: 'round 2', reviewProof: 'proof-2' });
  editor.reviewCompileRequested = false;
  await publish({ ...manualProposal, status: 'reverted' });
  expect(editor.diffReview).toBeNull();
  expect(editor.pendingChangesets).toHaveLength(0);
  expect(editor.reviewCompileRequested).toBe(true);
  expect(root.querySelector('.cs-file')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('highlights a new MCP proposal once, without applying, compiling or jumping to a hunk', async () => {
  vi.useFakeTimers();
  status = repairGrant('follow');
  editor.openFile('main.tex');
  const open = vi.spyOn(editor, 'openDiffReview');
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === reviewPath ? snapshot : read(path));
  mount(() => [h(DesktopMcp), h(ChangesetBar)]);
  await vi.advanceTimersByTimeAsync(0);
  pending = [proposal];
  await editor.loadPendingChangesets(); // Window focus can refresh the list before the MCP poll.
  expect(open).not.toHaveBeenCalled();
  status.revision++;
  await vi.advanceTimersByTimeAsync(2500);
  expect(open).toHaveBeenCalledWith([9], 'main.tex', false, true);
  expect(editor.diffReview).toMatchObject({ proposalId: 9, applied: false, current: 'new', hunkIdx: -1, noJump: true });
  expect(button('草稿 PDF')).toBeUndefined();
  expect(button('审查提案')).toBeUndefined();
  expect(button('保留此修改').disabled).toBe(true);
  root.querySelector('button[aria-label="下一处修改"]').click();
  await nextTick();
  expect(editor.diffReview.hunkIdx).toBe(0);
  expect(button('保留此修改').disabled).toBe(false);
  editor.closeDiffReview();
  status.revision++; // The same proposal still exists after unrelated MCP work.
  await vi.advanceTimersByTimeAsync(2500);
  expect(open).toHaveBeenCalledOnce();
  expect(editor.diffReview).toBeNull();
  expect(editor.lastSubmittedProposalSeq).toBe(1);
  expect(post).not.toHaveBeenCalled();
});

it('notifies once per MCP round and reopens a closed review only when its own file changes', async () => {
  vi.useFakeTimers();
  status = repairGrant('follow');
  editor.openFile('main.tex');
  const read = get.getMockImplementation();
  get.mockImplementation(path => {
    if (path !== reviewPath) return read(path);
    const revision = pending[0].files[0].reviewRevision;
    return { ...snapshot, revision, current: 'round ' + revision, reviewProof: 'proof-' + revision };
  });
  mount();
  await vi.advanceTimersByTimeAsync(0);
  async function publish(proposalRevision, reviewRevision) {
    pending = [{ ...proposal, proposalRevision, files: [{ ...proposal.files[0], reviewRevision }] }];
    await editor.loadPendingChangesets(); // A focus event can win the race against polling.
    status.revision++;
    await vi.advanceTimersByTimeAsync(2500);
  }
  await publish(3, 0);
  expect(editor.diffReview?.current).toBe('round 0');
  editor.closeDiffReview();
  await publish(4, 0);
  expect(editor.diffReview).toBeNull();
  await publish(5, 1);
  expect(editor.diffReview).toMatchObject({ proposalId: 9, current: 'round 1', hunkIdx: -1 });
  await publish(6, 2);
  await publish(6, 2);
  expect(editor.diffReview).toMatchObject({ current: 'round 2', revision: 2, reviewProof: 'proof-2', hunkIdx: -1 });
  expect(editor.lastSubmittedProposalSeq).toBe(4);
  expect(get.mock.calls.filter(([path]) => path === reviewPath)).toHaveLength(3);
  expect(editor.reviewCompileRequested).toBe(false);
  expect(post).not.toHaveBeenCalled();
});

it.each(['typing', 'draft', 'visual', 'other file', 'other review', 'competing proposal'])(
  'leaves the current editor alone on MCP arrival during %s', async scenario => {
    vi.useFakeTimers();
    status = repairGrant('project');
    const active = scenario === 'other file' ? 'other.tex' : 'main.tex';
    editor.openFile(active);
    const open = vi.spyOn(editor, 'openDiffReview');
    mount();
    await vi.advanceTimersByTimeAsync(0);
    pending = [proposal];
    if (scenario === 'typing') vi.spyOn(desktopFiles, 'get').mockReturnValue({ dirty: true });
    if (scenario === 'draft') editor.reviewDrafts.set(active, { proposalId: 9, edits: { 0: 'author' } });
    if (scenario === 'visual') editor.viewMode = 'visual';
    if (scenario === 'other review') {
      pending.push({ ...proposal, id: 8, files: [{ ...proposal.files[0], filePath: 'other.tex' }] });
      editor.diffReview = { proposalId: 8, filePath: 'other.tex' };
    }
    if (scenario === 'competing proposal') pending.push({ ...proposal, id: 8 });
    status.revision++;
    await vi.advanceTimersByTimeAsync(2500);
    expect(open).not.toHaveBeenCalled();
    expect(editor.activeFile).toBe(active);
    expect(editor.pendingChangesets).toEqual(pending);
    if (scenario === 'draft') expect(editor.reviewDrafts.get(active).edits[0]).toBe('author');
    if (scenario === 'other review') expect(editor.diffReview.proposalId).toBe(8);
    expect(post).not.toHaveBeenCalled();
  });

it('keeps a manual review requested between a focus refresh and the MCP notification', async () => {
  vi.useFakeTimers();
  status = repairGrant('project');
  editor.openFile('main.tex');
  const response = Promise.withResolvers();
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === reviewPath ? response.promise : read(path));
  mount();
  await vi.advanceTimersByTimeAsync(0);
  pending = [proposal];
  await editor.loadPendingChangesets();
  const opening = editor.openDiffReview([9], 'main.tex', false);
  status.revision++;
  await vi.advanceTimersByTimeAsync(2500);
  expect(get.mock.calls.filter(([path]) => path === reviewPath)).toHaveLength(1);
  response.resolve(snapshot);
  expect(await opening).toBe(true);
  expect(editor.diffReview).toMatchObject({ proposalId: 9, hunkIdx: 0, noJump: false });
});

it('does not reopen a manually inspected round on delayed SSE or polling', async () => {
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === reviewPath ? snapshot : read(path));
  editor.openFile('main.tex');
  mount(ChangesetBar);
  pending = [manualProposal];
  await editor.loadPendingChangesets();
  await click('审查', root);
  await click('退出审阅', root);
  await editor.reconcileChangeset(manualProposal);
  await editor.loadPendingChangesets({ notifyProposals: true });
  expect(editor.diffReview).toBeNull();
  expect(get.mock.calls.filter(([path]) => path === reviewPath)).toHaveLength(1);
  expect(post).not.toHaveBeenCalled();
});

it('reads the newest snapshot when a new MCP round arrives during manual opening', async () => {
  const first = Promise.withResolvers();
  const latest = { ...snapshot, revision: 1, current: 'second', reviewProof: 'second-proof' };
  const read = get.getMockImplementation();
  let calls = 0;
  get.mockImplementation(path => path !== reviewPath ? read(path) : ++calls === 1 ? first.promise : latest);
  pending = [proposal];
  editor.pendingChangesets = pending;
  editor.openFile('main.tex');
  mount(ChangesetBar);
  const opening = editor.openDiffReview([9], 'main.tex', false);
  pending = [{ ...proposal, proposalRevision: 4, files: [{ ...proposal.files[0], reviewRevision: 1 }] }];
  await editor.loadPendingChangesets({ notifyProposals: true });
  first.resolve(snapshot);
  expect(await opening).toBe(true);
  expect(editor.diffReview).toMatchObject({ revision: 1, current: 'second', hunkIdx: 0, noJump: false });
  expect(calls).toBe(2);
  expect(post).not.toHaveBeenCalled();
});

it.each(['switch', 'typing'])('ignores a delayed MCP review after a file change (%s)', async scenario => {
  vi.useFakeTimers();
  status = repairGrant('project');
  editor.openFile('main.tex');
  const response = Promise.withResolvers();
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === reviewPath ? response.promise : read(path));
  mount();
  await vi.advanceTimersByTimeAsync(0);
  pending = [proposal];
  status.revision++;
  await vi.advanceTimersByTimeAsync(2500);
  expect(get).toHaveBeenCalledWith(reviewPath, expect.anything());
  if (scenario === 'switch') editor.openFile('other.tex');
  else vi.spyOn(desktopFiles, 'get').mockReturnValue({ dirty: true });
  response.resolve(snapshot);
  await vi.advanceTimersByTimeAsync(0);
  expect(editor.diffReview).toBeNull();
  expect(editor.activeFile).toBe(scenario === 'switch' ? 'other.tex' : 'main.tex');
  expect(post).not.toHaveBeenCalled();
});

it.each(['follow', 'project'])('refreshes changed %s revisions, retries a busy review and stops polling on revoke', async scope => {
  vi.useFakeTimers();
  status = repairGrant(scope);
  const refresh = vi.spyOn(editor, 'loadPendingChangesets');
  mount();
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).toHaveBeenCalledTimes(1);
  if (scope === 'follow') status.follow.active = true;
  else status.active = true;
  status.revision = 1;
  pending = [proposal];
  refresh.mockResolvedValueOnce(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(root.querySelector('.connected')).toBeTruthy();
  expect(editor.pendingChangesets).toEqual(pending);
  expect(editor.lastSubmittedProposalSeq).toBe(1);
  status = { ...disabled, follow: noFollow };
  await vi.advanceTimersByTimeAsync(3000);
  get.mockClear();
  await vi.advanceTimersByTimeAsync(10000);
  expect(get).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it.each(['follow', 'project'])('loads a newer PDF after a %s package-only repair without replacing a concurrent or newer job', async scope => {
  vi.useFakeTimers();
  status = repairGrant(scope);
  editor.compile = { ...editor.compile, status: 'failed', jobId: 7, pdfJobId: 5, pdfUrl: 'old.pdf', errors: [{ message: 'missing package' }] };
  let published = 5;
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === base + '/compile/output' ? { pdfJobId: published, pdfUrl: published + '.pdf' } : read(path));
  mount();
  await vi.advanceTimersByTimeAsync(0);
  status = { ...status, revision: 1 };
  await vi.advanceTimersByTimeAsync(2500);
  expect(editor.compile.status).toBe('failed');
  expect(editor.pdfStamp).toBe(0);
  status = { ...status, revision: 2 };
  published = 8;
  await vi.advanceTimersByTimeAsync(2500);
  expect(editor.compile).toMatchObject({ status: 'success', errors: [], pdfJobId: 8, jobId: 8, pdfUrl: '8.pdf' });
  expect(editor.pdfStamp).toBe(1);
  status = { ...status, revision: 3 };
  published = 9;
  editor.compile.status = 'running';
  await vi.advanceTimersByTimeAsync(2500);
  expect(editor.compile.status).toBe('running');
  expect(editor.pdfStamp).toBe(1);
  expect(post).not.toHaveBeenCalled();
});

it('keeps a review PDF and its diagnostics when polling discovers a saved build', async () => {
  vi.useFakeTimers();
  status = repairGrant('follow');
  const preview = { ...editor.compile, status: 'failed', jobId: 'review-2', pdfJobId: 'review-1',
    reviewPreview: true, pdfReviewPreview: true, pdfUrl: 'review.pdf', errors: [{ message: 'draft error' }] };
  editor.compile = preview;
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === base + '/compile/output' ? { pdfJobId: 20, pdfUrl: '20.pdf' } : read(path));
  mount();
  await vi.advanceTimersByTimeAsync(0);
  status.revision = 1;
  await vi.advanceTimersByTimeAsync(2500);
  expect(editor.compile).toEqual(preview);
  expect(editor.pdfStamp).toBe(0);
});

it('finishes a pending revision after both grants are revoked and then stops polling', async () => {
  vi.useFakeTimers();
  status = repairGrant('follow');
  mount();
  await vi.advanceTimersByTimeAsync(0);
  const refresh = vi.spyOn(editor, 'loadPendingChangesets').mockResolvedValueOnce(false);
  const pdf = vi.spyOn(editor, 'loadPublishedPdf');
  status = { ...disabled, follow: noFollow, revision: 1 };
  pending = [proposal];
  await vi.advanceTimersByTimeAsync(5000);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(editor.pendingChangesets).toEqual(pending);
  expect(pdf).toHaveBeenCalledTimes(1);
  get.mockClear();
  await vi.advanceTimersByTimeAsync(10000);
  expect(get).not.toHaveBeenCalled();
});

const attachment = (filePath, fileReview = 'add') => ({
  filePath, fileReview, status: 'pending', applied: false, binary: true,
  beforeBytes: fileReview === 'add' ? 0 : 120, afterBytes: 240,
});

function reviewProposal(files, source = proposal) {
  pending = [{ ...source, files }];
  editor.pendingChangesets = pending;
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:draft'; } static revokeObjectURL() {} });
  const raw = vi.spyOn(api, 'raw').mockResolvedValue({ blob: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) });
  mount(ChangesetBar);
  return { raw };
}

it.each(['bar', 'queue', 'task'])('opens MCP text inline from the %s without fetching a PDF or applying changes', async entry => {
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === reviewPath ? snapshot : read(path));
  const { raw } = reviewProposal(entry === 'queue' ? [...proposal.files, attachment('panel.png')] : proposal.files);
  expect(root.textContent).toContain('CoreLatex MCP');
  expect(button('草稿 PDF')).toBeUndefined();
  expect(button('审查提案')).toBeUndefined();
  expect(await editor.applyProposalForReview([9], 'main.tex')).toBe(false);
  if (entry === 'task') editor.requestProposalReview('main.tex');
  else if (entry === 'queue') {
    await vi.waitFor(() => expect(document.querySelector('.text-review-row')).toBeTruthy());
    await click('查看详情', document.querySelector('.text-review-row'));
  } else await click('审查', root);
  await vi.waitFor(() => expect(editor.diffReview).toMatchObject({ proposalId: 9, applied: false, current: 'new', hunkIdx: 0 }));
  expect(document.querySelector('.proposal-item')).toBeNull();
  expect(raw).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(editor.reviewCompileRequested).toBe(false);
});

it('offers file decisions when a new empty MCP file has no text hunks', async () => {
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === reviewPath ? { ...snapshot, base: '', current: '', missing: true } : read(path));
  reviewProposal([{ ...proposal.files[0], adds: 0, dels: 0 }]);
  await click('审查', root);
  expect(editor.diffReview.hunks).toHaveLength(0);
  expect([...root.querySelectorAll('.cs-file button')].map(b => b.textContent.trim())).toEqual(['撤销', '应用']);
  expect(post).not.toHaveBeenCalled();
});

it('keeps proposal comparison available for competing edits to the same path', async () => {
  pending = [proposal, { ...proposal, id: 10 }];
  editor.pendingChangesets = pending;
  const read = get.getMockImplementation();
  get.mockImplementation(path => path === base + '/changesets/10/diff?file=main.tex'
    ? { before: 'old', after: 'alternative', proposalRevision: 1, reviewedContentHash: 'other' } : read(path));
  mount(ChangesetBar);
  expect(button('审查', root)).toBeUndefined();
  await click('审查提案', root);
  expect(document.querySelectorAll('.proposal-item')).toHaveLength(2);
  expect(button('草稿 PDF')).toBeUndefined();
  expect(button('应用并逐条审查')).toBeUndefined();
  expect(post).not.toHaveBeenCalled();
});

it('refreshes an open comparison when another agent revises or withdraws the same proposal', async () => {
  pending = [manualProposal];
  editor.pendingChangesets = pending;
  mount(ChangesetBar);
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  await click('应用', root);
  expect(document.querySelector('.proposal-item').textContent).toContain('new');
  const read = get.getMockImplementation();
  const latest = Promise.withResolvers();
  get.mockImplementation(path => path === base + '/changesets/9/diff?file=main.tex' ? latest.promise : read(path));
  pending = [{ ...proposal, proposalRevision: 4 }];
  await editor.loadPendingChangesets({ notifyProposals: true });
  await nextTick();
  expect(button('应用此提案')).toBeUndefined();
  latest.resolve({ before: 'old', after: 'revised', proposalRevision: 4, reviewedContentHash: 'new-proof', manualOnly: true });
  await wait();
  expect(document.querySelector('.proposal-item').textContent).toContain('revised');
  editor.upsertChangeset({ ...manualProposal, status: 'reverted' });
  await nextTick();
  expect(document.querySelector('.proposal-item')).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
});

it('shows the two PDF attachment versions with the standard file review controls', async () => {
  const pdf = attachment('附图/figure 1.pdf', 'replace');
  const { raw } = reviewProposal([pdf]);
  await vi.waitFor(() => expect(document.querySelector('.review-check input')).toBeTruthy());
  const review = document.querySelector('.editor-file-review');
  expect(button('草稿 PDF')).toBeUndefined();
  expect(raw.mock.calls.map(([path]) => path)).toEqual(['before', 'after'].map(side =>
    base + '/changesets/9/preview?file=' + encodeURIComponent(pdf.filePath) + '&side=' + side + '&revision=3&hash=snapshot'));
  expect(post).not.toHaveBeenCalled();
  expect(editor.reviewCompileRequested).toBe(false);
  expect(button('确认替换', review).disabled).toBe(true);
  post.mockImplementationOnce(async () => {
    pending = [];
    return { changeset: { ...proposal, status: 'accepted', files: [{ ...pdf, status: 'accepted', applied: true }] } };
  });
  review.querySelector('.review-check input').click();
  await nextTick();
  await click('确认替换', review);
  expect(post).toHaveBeenCalledWith(base + '/changesets/9/accept', {
    filePath: pdf.filePath, expectedRevision: 3, reviewedContentHash: 'snapshot', confirmFile: true,
  });
  expect(editor.reviewCompileRequested).toBe(true);
});

it('replaces the attachment preview and clears confirmation on a new round with the same proposal ID', async () => {
  const pdf = attachment('figure.pdf', 'replace');
  const { raw } = reviewProposal([pdf]);
  const confirm = () => document.querySelector('.review-check input');
  await vi.waitFor(() => expect(confirm()?.disabled).toBe(false));
  confirm().click();
  await nextTick();
  expect(button('确认替换').disabled).toBe(false);
  pending = [{ ...proposal, proposalRevision: 4, files: [{ ...pdf, afterBytes: 360 }] }];
  await editor.loadPendingChangesets({ notifyProposals: true });
  await vi.waitFor(() => expect(raw).toHaveBeenCalledTimes(4));
  expect(raw.mock.calls.slice(2).map(([path]) => path)).toEqual(['before', 'after'].map(side =>
    base + '/changesets/9/preview?file=figure.pdf&side=' + side + '&revision=4&hash=snapshot'));
  await vi.waitFor(() => expect(confirm()?.checked).toBe(false));
  expect(button('确认替换').disabled).toBe(true);
  expect(root.querySelectorAll('.cs-file')).toHaveLength(1);
  expect(post).not.toHaveBeenCalled();
});

it('keeps a dismissed attachment queue closed on text-only revisions and shows changed attachments once', async () => {
  const image = { ...attachment('figure.png'), reviewRevision: 0 };
  const { raw } = reviewProposal([...proposal.files, image]);
  await vi.waitFor(() => expect(document.querySelector('.deletion-queue')).toBeTruthy());
  await click('稍后处理');
  const update = async revision => {
    pending = [{ ...proposal, proposalRevision: 4 + revision, files: [
      { ...proposal.files[0], reviewRevision: 1 }, { ...image, reviewRevision: revision },
    ] }];
    await editor.loadPendingChangesets({ notifyProposals: true });
    await wait();
  };
  await update(0);
  expect(document.querySelector('.deletion-queue')).toBeNull();
  await update(1);
  await vi.waitFor(() => expect(document.querySelectorAll('.deletion-queue .review-row')).toHaveLength(2));
  expect(document.querySelectorAll('.review-row[aria-label="figure.png"]')).toHaveLength(1);
  expect(raw).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it.each(['accept', 'revert'])('compiles the kept text when the last image decision completes a mixed proposal (%s)', async action => {
  const image = attachment('figures/new/panel.jpg');
  reviewProposal([...proposal.files, image]);
  const row = path => document.querySelector(`.review-row[aria-label="${path}"]`);
  await vi.waitFor(() => expect(row(image.filePath)).toBeTruthy());
  expect(button('查看详情', row(image.filePath))).toBeTruthy();
  expect(button('草稿 PDF')).toBeUndefined();
  expect(button('审查提案')).toBeUndefined();
  post.mockImplementationOnce(async () => {
    pending = [{ ...proposal, files: [{ ...proposal.files[0], status: 'accepted', applied: true }, image] }];
    return { changesets: pending, proposalResults: [{ id: 9, filePath: 'main.tex', expectedRevision: 3, status: 'accepted' }] };
  });
  await click('应用', row('main.tex'));
  expect(post).toHaveBeenCalledWith(base + '/review/resolve-batch', expect.objectContaining({
    action: 'accept', proposals: [{ id: 9, filePath: 'main.tex', expectedRevision: 3 }],
  }));
  expect(editor.reviewCompileRequested).toBe(false);
  expect(button('查看详情', root)).toBeTruthy();
  post.mockImplementationOnce(async () => {
    pending = [];
    return { changeset: { ...proposal, status: 'accepted', files: [
      { ...proposal.files[0], status: 'accepted', applied: true },
      { ...image, status: action === 'accept' ? 'accepted' : 'reverted', applied: action === 'accept' },
    ] } };
  });
  await click(action === 'accept' ? '应用' : '撤销', row(image.filePath));
  if (action === 'accept') expect(post).toHaveBeenLastCalledWith(base + '/changesets/9/accept', {
    filePath: image.filePath, expectedRevision: 3, reviewedContentHash: 'snapshot', confirmFile: true,
  });
  else expect(post).toHaveBeenLastCalledWith(base + '/changesets/9/revert', expect.objectContaining({ filePath: image.filePath }));
  expect(editor.reviewCompileRequested).toBe(true);
});

it.each(['accept', 'revert'])('compiles only once for an approved attachment batch and skips discarded files (%s)', async action => {
  const files = [attachment('fig/new.png'), attachment('fig/cover.jpeg', 'replace')];
  reviewProposal(files);
  const status = action === 'accept' ? 'accepted' : 'reverted';
  await vi.waitFor(() => expect(document.querySelector('.deletion-queue')).toBeTruthy());
  post.mockImplementationOnce(async (_, { fileReviews }) => {
    pending = [];
    return { changesets: [], fileResults: fileReviews.map(item => ({ ...item, status })) };
  });
  await click(action === 'accept' ? '全部应用' : '全部撤销', document.querySelector('.editor-file-review'));
  expect(post).toHaveBeenCalledWith(base + '/review/resolve-batch', {
    action, files: [], reconcile: true, fileReviews: files.map(({ filePath, fileReview: kind }) => ({
      id: 9, filePath, kind, expectedRevision: 3, applied: false,
      ...(action === 'accept' && { confirmFile: true, reviewedContentHash: 'snapshot' }),
    })),
  });
  expect(editor.reviewCompileRequested).toBe(action === 'accept');
});

it('does not give a regular attachment review an MCP draft or trigger compilation', async () => {
  const image = attachment('figure.png');
  reviewProposal([image], { id: 9, status: 'pending', proposalRevision: 3, applied: false });
  await vi.waitFor(() => expect(document.querySelector('.review-detail')).toBeTruthy());
  expect(button('草稿 PDF')).toBeUndefined();
  post.mockImplementationOnce(async () => {
    pending = [];
    return { changeset: { id: 9, status: 'accepted', proposalRevision: 3, files: [{ ...image, status: 'accepted', applied: true }] } };
  });
  await click('稍后处理', document.querySelector('.editor-file-review'));
  await click('应用', root);
  expect(post).toHaveBeenCalledTimes(1);
  expect(editor.reviewCompileRequested).toBe(false);
});

it.each(['accept', 'revert'])('reopens a stale approval and resolves only the reviewed revision (%s)', async action => {
  pending = [proposal];
  editor.pendingChangesets = pending;
  mount(ChangesetBar);
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  await click('应用', root);
  expect(post).toHaveBeenCalledWith(base + '/review/resolve-batch', expect.objectContaining({
    action: 'accept', proposals: [{ filePath: 'main.tex', id: 9, expectedRevision: 3 }],
  }));
  expect(document.body.textContent).toContain('提案预览已更新');
  expect(document.querySelector('.proposal-item').textContent).toContain('CoreLatex MCP');
  expect(button('应用并逐条审查')).toBeUndefined();
  expect(button('草稿 PDF')).toBeUndefined();
  post.mockImplementationOnce(async () => { pending = []; return {}; });
  await click(action === 'accept' ? '应用此提案' : '放弃此提案');
  expect(post).toHaveBeenLastCalledWith(base + '/changesets/9/' + action, {
    filePath: 'main.tex', expectedRevision: 3, ...(action === 'accept' && { reviewedContentHash: 'snapshot' }),
  });
  expect(editor.reviewCompileRequested).toBe(action === 'accept');
  expect(root.querySelector('.cs-file')).toBeNull();
});
