// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, h } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ElementPlus from 'element-plus';
import App from '../src/App.vue';
import DesktopMcp from '../src/components/editor/DesktopMcp.vue';
import { api } from '../src/api.js';
import { desktopFiles } from '../src/lib/desktopFiles.js';
import { useProjectContext, useWorkspaceContext } from '../src/lib/projectContext.js';
import { saveWorkspaceSession } from '../src/lib/workspaceSession.js';
import { useAuthStore } from '../src/stores/auth.js';
import { useDesktopUpdatesStore } from '../src/stores/desktopUpdates.js';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));

let pinia, app, root, router, workspace, editors, report, grant, follow, revision, get;
const workspacePath = '/api/desktop/mcp/workspace';
const projects = ['A', 'B'].map(publicId => ({ publicId, name: '论文 ' + publicId }));
const disabled = { enabled: false, mode: null, active: false };
const tick = () => vi.advanceTimersByTimeAsync(0);
const latest = () => report.mock.calls.at(-1)[0];
const editorView = {
  setup() {
    const { projectId, editor } = useProjectContext();
    workspace = useWorkspaceContext();
    editor.projectId = projectId;
    editor.project = projects.find(project => project.publicId === projectId);
    editors[projectId] = editor;
    return () => h(DesktopMcp);
  },
};
async function visit(path) {
  await router.push(path);
  await tick();
}
async function mount(path) {
  await visit(path);
  app = createApp(App).use(pinia).use(router).use(ElementPlus);
  app.mount(root);
  await tick();
}
async function click(label) {
  const button = [...document.querySelectorAll('button')].find(el => el.textContent.trim() === label);
  expect(button?.disabled, label).toBe(false);
  button.click();
  await tick();
}
beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement('div');
  document.body.append(root);
  pinia = createPinia();
  vi.spyOn(useDesktopUpdatesStore(pinia), 'start').mockImplementation(() => {});
  router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'projects', component: { render: () => null } },
    { path: '/settings', name: 'settings', component: { render: () => null } },
    { path: '/project/:id', name: 'editor', component: editorView },
  ] });
  editors = {};
  follow = { ...disabled, lockedProjects: [] };
  revision = { A: 0, B: 0 };
  report = vi.fn().mockResolvedValue({});
  grant = vi.fn();
  vi.spyOn(api, 'post').mockImplementation((path, body) =>
    path === workspacePath ? report(body) : grant(path, body));
  get = vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path.endsWith('/desktop-mcp')) return { ...disabled, follow, revision: revision[path.split('/')[3]] };
    if (path.includes('view=all')) return { projects: projects.map(p => ({ ...p, archived: true })) };
    if (path.includes('view=archived')) return { projects: [] };
    if (path.includes('/changesets?')) return { changesets: [] };
    return {};
  });
});
afterEach(() => {
  app?.unmount();
  root.remove();
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
});

it('reports the routed editor, ignores window blur and stale failures, and clears the target outside the editor', async () => {
  await mount('/');
  expect(latest()).toMatchObject({ activeProjectId: null, openProjectIds: [] });
  const first = Promise.withResolvers();
  report.mockReturnValueOnce(first.promise);
  await visit('/project/A');
  expect(latest()).toMatchObject({ activeProjectId: 'A', openProjectIds: ['A'] });
  await visit('/project/B');
  expect(latest()).toMatchObject({ activeProjectId: 'B', openProjectIds: ['A', 'B'] });
  const count = report.mock.calls.length;
  first.reject(new Error('delayed failure'));
  window.dispatchEvent(new Event('blur'));
  await vi.advanceTimersByTimeAsync(14_999);
  expect(report).toHaveBeenCalledTimes(count);
  await vi.advanceTimersByTimeAsync(1);
  expect(report).toHaveBeenCalledTimes(count + 1);
  expect(latest()).toMatchObject({ activeProjectId: 'B', openProjectIds: ['A', 'B'] });
  await visit('/project/A');
  expect(latest()).toMatchObject({ activeProjectId: 'A', openProjectIds: ['A', 'B'] });
  await workspace.closeProject(projects[0]);
  await tick();
  expect(latest()).toMatchObject({ activeProjectId: 'B', openProjectIds: ['B'] });
  await visit('/settings');
  expect(latest()).toMatchObject({ activeProjectId: null, openProjectIds: ['B'] });
  await workspace.closeProject(projects[1]);
  await tick();
  expect(latest()).toMatchObject({ activeProjectId: null, openProjectIds: [] });
  const ids = report.mock.calls.map(([body]) => body.sequence);
  expect(ids.every((id, index) => Number.isSafeInteger(id) && (!index || id > ids[index - 1]))).toBe(true);
  app.unmount();
  app = null;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(report).toHaveBeenCalledTimes(ids.length);
});

it('does not present the saved active tab as a current project when restoring on the home page', async () => {
  saveWorkspaceSession(1, { projects, activeProjectId: 'A' });
  useAuthStore(pinia).user = { id: 1 };
  await mount('/');
  expect(latest()).toMatchObject({ activeProjectId: null, openProjectIds: ['A', 'B'] });
  expect(report.mock.calls.every(([body]) => body.activeProjectId === null)).toBe(true);
});

it('refreshes a previously disabled cached tab and observes completion in the locked background project', async () => {
  await mount('/project/B');
  await visit('/project/A');
  follow = { enabled: true, mode: 'repair', active: true, lockedProjects: ['论文 A'] };
  await click('MCP 插件');
  expect(document.querySelector('.locked').textContent).toContain('论文 A');
  const pendingA = vi.spyOn(editors.A, 'loadPendingChangesets');
  const pdfA = vi.spyOn(editors.A, 'loadPublishedPdf');
  await visit('/project/B');
  expect(root.querySelector('.mcp-trigger').title).toContain('自动跟随 · 修复 · 已连接');
  expect(root.querySelector('.mcp-trigger').getAttribute('aria-expanded')).toBe('false');
  await click('MCP 插件');
  expect(document.querySelector('.target .project').textContent).toBe('论文 B');
  expect(document.querySelector('.locked').textContent).toContain('论文 A');
  const pendingB = vi.spyOn(editors.B, 'loadPendingChangesets');
  follow = { ...follow, lockedProjects: [] };
  revision.A++;
  await vi.advanceTimersByTimeAsync(2500);
  expect(document.querySelector('.locked')).toBeNull();
  expect(pendingA).toHaveBeenCalledTimes(1);
  expect(pdfA).toHaveBeenCalledWith({ refresh: true });
  expect(pendingB).not.toHaveBeenCalled();
  expect(latest().activeProjectId).toBe('B');
});

it('starts observing a cached project targeted by name as soon as follow is granted in another tab', async () => {
  await mount('/project/B');
  await visit('/project/A');
  grant.mockImplementationOnce(async () => {
    follow = { enabled: true, mode: 'read', active: false, lockedProjects: [] };
    return { ...disabled, follow, revision: 0, config: { mcpServers: { corelatex: {} } } };
  });
  await click('MCP 插件');
  await click('开启自动跟随');
  expect(grant).toHaveBeenCalledWith('/api/projects/A/desktop-mcp?scope=follow', { mode: 'read' });
  expect(document.body.textContent).toContain('已开启自动跟随');
  const pendingB = vi.spyOn(editors.B, 'loadPendingChangesets');
  revision.B++;
  await vi.advanceTimersByTimeAsync(2500);
  expect(pendingB).toHaveBeenCalledTimes(1);
  expect(latest().activeProjectId).toBe('A');
});

it('flushes edits and rechecks the target before pairing, and never grants after switching tabs mid-sync', async () => {
  const flush = vi.spyOn(desktopFiles, 'flush').mockResolvedValue();
  await mount('/project/A');
  await click('MCP 插件');
  report.mockRejectedValueOnce(new Error('offline'));
  await click('开启自动跟随');
  expect(flush).toHaveBeenCalledWith('A');
  expect(document.body.textContent).toContain('未能同步当前项目');
  expect(grant).not.toHaveBeenCalled();
  const pending = Promise.withResolvers();
  report.mockReturnValueOnce(pending.promise);
  await click('开启自动跟随');
  expect(latest().activeProjectId).toBe('A');
  await visit('/project/B');
  pending.resolve({});
  await tick();
  expect(grant).not.toHaveBeenCalled();
  expect(latest().activeProjectId).toBe('B');
  expect(get).toHaveBeenCalledWith('/api/projects/B/desktop-mcp', expect.anything());
});
