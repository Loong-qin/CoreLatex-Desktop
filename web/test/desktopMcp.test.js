// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import { api } from '../src/api.js';
import { desktopFiles } from '../src/lib/desktopFiles.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import DesktopMcp from '../src/components/editor/DesktopMcp.vue';
import ChangesetBar from '../src/components/editor/ChangesetBar.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));
vi.mock('../src/lib/pdfDocument.js', () => ({
  loadPdf: async () => ({ numPages: 2, getPage: async () => ({ getViewport: () => ({ width: 640 }) }) }),
  renderPage: async () => ({ task: { promise: Promise.resolve() } }),
}));

const base = '/api/projects/abc';
const endpoint = base + '/desktop-mcp';
const disabled = { enabled: false, mode: null, active: false, revision: 0 };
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
  status = disabled;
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
    throw new Error(path);
  });
  post = vi.spyOn(api, 'post').mockImplementation(async (path, { mode }) => {
    if (path !== endpoint) throw new Error(path);
    status = grant(mode);
    const server = { command: 'node', args: ['plugin.mjs'], env: { CORELATEX_MCP_TOKEN: 'secret-' + mode } };
    return { ...status, config: { mcpServers: { corelatex: server } } };
  });
  vi.spyOn(api, 'del').mockImplementation(async () => (status = disabled));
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

it('flushes the project before granting read access, copies only on request, rotates and revokes', async () => {
  mount();
  await click('MCP 插件');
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
  flush.mockRejectedValueOnce(new Error('保存失败'));
  await click('授权并生成配置');
  expect(document.body.textContent).toContain('保存失败');
  expect(post).not.toHaveBeenCalled();
  let release;
  post.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await click('授权并生成配置');
  await click('关闭');
  status = grant('read');
  release({ ...status, config: { mcpServers: { corelatex: { env: { token: 'late' } } } } });
  await wait();
  await click('MCP 插件');
  expect(button('重置配置')).toBeTruthy();
  expect(button('复制 MCP 配置')).toBeUndefined();
  expect(copy).not.toHaveBeenCalled();
});

it('refreshes only changed revisions, retries a busy review and stops polling on revoke', async () => {
  vi.useFakeTimers();
  status = grant('repair');
  const refresh = vi.spyOn(editor, 'loadPendingChangesets');
  mount();
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).toHaveBeenCalledTimes(1);
  status = { ...status, active: true, revision: 1 };
  pending = [proposal];
  refresh.mockResolvedValueOnce(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(refresh).toHaveBeenCalledTimes(3);
  expect(root.querySelector('.connected')).toBeTruthy();
  expect(editor.pendingChangesets).toEqual(pending);
  expect(editor.lastSubmittedProposalSeq).toBe(1);
  status = disabled;
  await vi.advanceTimersByTimeAsync(3000);
  get.mockClear();
  await vi.advanceTimersByTimeAsync(10000);
  expect(get).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('loads a newer published PDF after a package-only repair without replacing a concurrent or newer job', async () => {
  vi.useFakeTimers();
  status = grant('repair');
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

it('previews the MCP snapshot and diff without applying, then approves only the reviewed revision', async () => {
  const applied = vi.fn();
  pending = [proposal];
  editor.pendingChangesets = pending;
  vi.stubGlobal('URL', class extends URL { static createObjectURL() { return 'blob:draft'; } static revokeObjectURL() {} });
  const raw = vi.spyOn(api, 'raw').mockResolvedValue({ blob: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }) });
  mount(ChangesetBar, { onMcpApplied: applied });
  expect(root.textContent).toContain('CoreLatex MCP');
  expect(button('逐条审查')).toBeUndefined();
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
