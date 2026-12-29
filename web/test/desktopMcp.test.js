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
const proposal = {
  id: 9, status: 'pending', externalAgent: 'CoreLatex MCP', applied: false, manualOnly: true, proposalRevision: 3,
  files: [{ filePath: 'main.tex', status: 'pending', applied: false, adds: 1, dels: 1 }],
};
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
      if (file?.fileReview) return { ...file, proposalRevision: 3, reviewedContentHash: 'snapshot', manualOnly: true };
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

it('flushes the project before granting read access, copies only on request, rotates and revokes', async () => {
  mount();
  await click('MCP 插件');
  await select('project');
  expect(document.querySelector('input[value=read]').checked).toBe(true);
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
  await click('重置配置');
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
  await click('重置配置');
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

function reviewProposal(files, source = proposal) {
  const applied = vi.fn();
  pending = [{ ...source, files }];
  editor.pendingChangesets = pending;
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:draft'; } static revokeObjectURL() {} });
  const raw = vi.spyOn(api, 'raw').mockResolvedValue({ blob: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) });
  mount(ChangesetBar, { onMcpApplied: applied });
  return { applied, raw };
}

it('previews the MCP snapshot and diff without applying, then approves only the reviewed revision', async () => {
  const { applied, raw } = reviewProposal(proposal.files);
  expect(root.textContent).toContain('CoreLatex MCP');
  expect(button('逐条审查', root)?.disabled).toBe(false);
  expect(await editor.applyProposalForReview([9], 'main.tex')).toBe(false);
  await click('草稿 PDF', root);
  expect(raw).toHaveBeenCalledWith(endpoint + '/proposals/9/pdf', expect.objectContaining({ cache: 'no-store' }));
  await vi.waitFor(() => expect(document.querySelector('.draft-pdf canvas')).toBeTruthy());
  await click('关闭', document.querySelector('.draft-pdf').closest('.el-dialog'));
  await click('审查提案', root);
  expect(document.querySelector('.proposal-item').textContent).toContain('CoreLatex MCP');
  expect(button('应用并逐条审查')).toBeUndefined();
  expect(post).not.toHaveBeenCalled();
  expect(applied).not.toHaveBeenCalled();
  post.mockImplementationOnce(async () => { pending = []; return {}; });
  await click('应用此提案');
  expect(post).toHaveBeenCalledWith(base + '/changesets/9/accept', {
    filePath: 'main.tex', expectedRevision: 3, reviewedContentHash: 'snapshot',
  });
  expect(applied).toHaveBeenCalledTimes(1);
  expect(root.querySelector('.cs-file')).toBeNull();
});

const attachment = (filePath, fileReview = 'add') => ({
  filePath, fileReview, status: 'pending', applied: false, binary: true,
  beforeBytes: fileReview === 'add' ? 0 : 120, afterBytes: 240,
});

it('shows both PDF versions and the compiled draft for an attachment-only MCP proposal before approval', async () => {
  const pdf = attachment('附图/figure 1.pdf', 'replace');
  const { applied, raw } = reviewProposal([pdf]);
  await vi.waitFor(() => expect(document.querySelector('.review-check input')).toBeTruthy());
  const review = document.querySelector('.editor-file-review');
  expect(button('草稿 PDF', root)).toBeTruthy();
  expect(button('确认替换', review).disabled).toBe(true);
  expect(raw.mock.calls.map(([path]) => path)).toEqual(['before', 'after'].map(side =>
    base + '/changesets/9/preview?file=' + encodeURIComponent(pdf.filePath) + '&side=' + side + '&revision=3&hash=snapshot'));
  await click('草稿 PDF', review);
  expect(raw).toHaveBeenLastCalledWith(endpoint + '/proposals/9/pdf', expect.objectContaining({ cache: 'no-store' }));
  await vi.waitFor(() => expect(document.querySelector('.draft-pdf canvas')).toBeTruthy());
  await click('关闭', document.querySelector('.draft-pdf').closest('.el-dialog'));
  expect(post).not.toHaveBeenCalled();
  expect(applied).not.toHaveBeenCalled();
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
  expect(applied).toHaveBeenCalledTimes(1);
});

it.each(['accept', 'revert'])('compiles the kept text when the last image decision completes a mixed proposal (%s)', async action => {
  const image = attachment('figures/new/panel.jpg');
  const { applied } = reviewProposal([...proposal.files, image]);
  const row = path => document.querySelector(`.review-row[aria-label="${path}"]`);
  await vi.waitFor(() => expect(button('草稿 PDF', row(image.filePath))).toBeTruthy());
  post.mockImplementationOnce(async () => {
    pending = [{ ...proposal, files: [{ ...proposal.files[0], status: 'accepted', applied: true }, image] }];
    return { changesets: pending, proposalResults: [{ id: 9, filePath: 'main.tex', expectedRevision: 3, status: 'accepted' }] };
  });
  await click('应用', row('main.tex'));
  expect(post).toHaveBeenCalledWith(base + '/review/resolve-batch', expect.objectContaining({
    action: 'accept', proposals: [{ id: 9, filePath: 'main.tex', expectedRevision: 3 }],
  }));
  expect(applied).not.toHaveBeenCalled();
  expect(button('草稿 PDF', root)).toBeTruthy();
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
  expect(applied).toHaveBeenCalledTimes(1);
});

it.each(['accept', 'revert'])('compiles only once for an approved attachment batch and skips discarded files (%s)', async action => {
  const files = [attachment('fig/new.png'), attachment('fig/cover.jpeg', 'replace')];
  const { applied } = reviewProposal(files);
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
  expect(applied).toHaveBeenCalledTimes(action === 'accept' ? 1 : 0);
});

it('does not give a regular attachment review an MCP draft or trigger compilation', async () => {
  const image = attachment('figure.png');
  const { applied } = reviewProposal([image], { id: 9, status: 'pending', proposalRevision: 3, applied: false });
  await vi.waitFor(() => expect(document.querySelector('.review-detail')).toBeTruthy());
  expect(button('草稿 PDF')).toBeUndefined();
  post.mockImplementationOnce(async () => {
    pending = [];
    return { changeset: { id: 9, status: 'accepted', proposalRevision: 3, files: [{ ...image, status: 'accepted', applied: true }] } };
  });
  await click('稍后处理', document.querySelector('.editor-file-review'));
  await click('应用', root);
  expect(post).toHaveBeenCalledTimes(1);
  expect(applied).not.toHaveBeenCalled();
});

it('reopens the diff on a stale row approval and never compiles a rejected proposal', async () => {
  pending = [proposal];
  editor.pendingChangesets = pending;
  const applied = vi.fn();
  mount(ChangesetBar, { onMcpApplied: applied });
  post.mockRejectedValueOnce(Object.assign(new Error('文件已变化'), { status: 409 }));
  await click('应用', root);
  expect(post).toHaveBeenCalledWith(base + '/review/resolve-batch', expect.objectContaining({
    action: 'accept', proposals: [{ filePath: 'main.tex', id: 9, expectedRevision: 3 }],
  }));
  expect(document.body.textContent).toContain('提案预览已更新');
  post.mockImplementationOnce(async () => { pending = []; return {}; });
  await click('放弃此提案');
  expect(post).toHaveBeenLastCalledWith(base + '/changesets/9/revert', { filePath: 'main.tex', expectedRevision: 3 });
  expect(applied).not.toHaveBeenCalled();
});
