// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ElementPlus from 'element-plus';
import { DataAnalysis, Memo, TrendCharts } from '@element-plus/icons-vue';
import { api } from '../src/api.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import { useAgentStore } from '../src/stores/agent.js';
import EditorView from '../src/views/EditorView.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));
vi.mock('../src/components/editor/CodeEditor.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/AgentPanel.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/PdfPanel.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/WorkspacePanel.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/FileTree.vue', () => ({ default: () => null }));

let app, pinia;
afterEach(() => {
  app?.unmount();
  disposePinia(pinia);
  vi.restoreAllMocks();
  localStorage.clear();
});

async function openProject(installed) {
  const engines = installed ? ['pdflatex'] : [];
  const runtime = { version: 'system', enabled: true, installed, available: installed, downloadable: true, engines };
  const project = { publicId: 'example', name: 'Project', texVersion: 'system' };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/project/:id', name: 'editor', component: EditorView },
    { path: '/settings', name: 'settings', component: () => null },
  ] });
  await router.push('/project/example');
  pinia = createPinia();
  const editor = useEditorStore(pinia);
  const agent = useAgentStore(pinia);
  vi.spyOn(agent, 'loadSettings').mockResolvedValue();
  vi.spyOn(agent, 'restoreActiveRun').mockResolvedValue();
  const compile = vi.spyOn(editor, 'compileProject').mockResolvedValue();
  const toast = vi.spyOn(useUiStore(pinia), 'toast').mockImplementation(() => {});
  const post = vi.spyOn(api, 'post').mockResolvedValue({});
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/api/projects/example?summary=1') return { project, myRole: 'owner' };
    if (path === '/api/projects/example/desktop-mcp') return { enabled: false, mode: null, active: false, revision: 0 };
    if (path === '/api/projects/example/tree?excludeWorkspace=1') return { tree: [] };
    if (path === '/api/tex/runtimes') return { desktop: { engines }, versions: [runtime] };
    return {};
  });
  const root = document.createElement('div');
  app = createApp(EditorView).use(pinia).use(router).use(ElementPlus);
  for (const icon of [DataAnalysis, Memo, TrendCharts]) app.component(icon.name, icon);
  app.mount(root);
  await vi.waitFor(() => expect(root.querySelector('.desktop-compile-run')).toBeTruthy());
  return { editor, root, compile, toast, post };
}

it.each([false, true])('opens a project and checks its runtime before compiling (installed=%s)', async installed => {
  const { editor, root, compile, toast, post } = await openProject(installed);
  expect(editor.project.name).toBe('Project');
  expect(compile).toHaveBeenCalledTimes(installed ? 1 : 0);
  root.querySelector('.desktop-compile-run').click();
  await nextTick();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
  expect(compile).toHaveBeenCalledTimes(installed ? 3 : 0);
  if (!installed) {
    expect(editor.rightTab).toBe('info');
    expect(root.querySelector('[data-tex-version="system"] .tex-download')).toBeTruthy();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('TeX Live'), 'warn');
  }
  expect(post).not.toHaveBeenCalled();
});

it.each(['ready', 'busy', 'missing'])('compiles once after batch approval only if the editor can compile (%s)', async runtime => {
  const { editor, root, compile, post } = await openProject(runtime !== 'missing');
  expect(root.querySelector('.topbar .mcp-trigger')?.textContent).toContain('MCP 插件');
  compile.mockClear();
  if (runtime === 'busy') editor.compile.status = 'running';
  editor.pendingChangesets = [{ id: 9, externalAgent: 'CoreLatex MCP', status: 'pending', manualOnly: true, applied: false,
    files: [{ filePath: 'main.tex', status: 'pending', applied: false }, { filePath: 'refs.bib', status: 'pending', applied: false }] }];
  post.mockImplementationOnce(async (_, { proposals }) => ({ changesets: [],
    proposalResults: proposals.map(item => ({ ...item, status: 'accepted' })) }));
  await nextTick();
  const apply = [...root.querySelectorAll('.cs-head button')].find(button => button.textContent.trim() === '全部应用');
  apply.click();
  await vi.waitFor(() => expect(root.querySelector('.cs-head')).toBeNull());
  expect(post).toHaveBeenCalledTimes(1);
  expect(compile).toHaveBeenCalledTimes(runtime === 'ready' ? 1 : 0);
  if (runtime === 'busy') {
    editor.compile.status = 'failed';
    await nextTick();
    expect(compile).toHaveBeenCalledOnce();
    expect(editor.reviewCompileRequested).toBe(false);
  }
});

it.each([
  ['preview', 'poll'], ['running', 'poll'], ['preview', 'SSE'], ['running', 'upsert'],
])('refreshes a live PDF once when a proposal changes (%s, %s)', async (state, source) => {
  const { editor, compile, post } = await openProject(true);
  compile.mockClear();
  const proposal = { id: 9, ...(source === 'poll' && { externalAgent: 'CoreLatex MCP' }), status: 'pending', manualOnly: true, applied: false,
    proposalRevision: 0, files: [{ filePath: 'main.tex', status: 'pending', applied: false, reviewRevision: 0 }] };
  editor.pendingChangesets = [proposal];
  if (state === 'running') editor.compile.status = 'running';
  else editor.compile.pdfReviewPreview = true;
  const changesets = [{ ...proposal, proposalRevision: 1, files: [{ ...proposal.files[0], reviewRevision: 1 }] }];
  const read = api.get.getMockImplementation();
  api.get.mockImplementation(path => path.endsWith('/changesets?status=pending') ? { changesets } : read(path));
  if (source === 'SSE') await editor.reconcileChangeset(proposal);
  else if (source === 'upsert') editor.upsertChangeset(changesets[0]);
  else await editor.loadPendingChangesets();
  await editor.loadPendingChangesets({ notifyProposals: true });
  if (state === 'running') {
    expect(compile).not.toHaveBeenCalled();
    editor.compile.status = 'success';
  }
  await nextTick();
  expect(compile).toHaveBeenCalledOnce();
  expect(editor.reviewCompileRequested).toBe(false);
  expect(post).not.toHaveBeenCalled();
});

it('updates an existing review PDF when a later MCP task adds or withdraws whole proposals', async () => {
  const { editor, compile } = await openProject(true);
  compile.mockClear();
  editor.compile.pdfReviewPreview = true;
  const proposal = { id: 9, externalAgent: 'CoreLatex MCP', status: 'pending', manualOnly: true, applied: false,
    proposalRevision: 0, files: [{ filePath: 'main.tex', status: 'pending', applied: false, reviewRevision: 0 }] };
  editor.pendingChangesets = [proposal];
  editor._applyPendingChangesets([proposal, { ...proposal, id: 10, files: [{ ...proposal.files[0], filePath: 'extra.tex' }] }]);
  await nextTick();
  expect(compile).toHaveBeenCalledOnce();
  editor._applyPendingChangesets([]);
  await nextTick();
  expect(compile).toHaveBeenCalledTimes(2);
});
