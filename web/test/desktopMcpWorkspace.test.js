// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, h } from 'vue';
import { EditorState } from '@codemirror/state';
import { createPinia, disposePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ElementPlus from 'element-plus';
import App from '../src/App.vue';
import DesktopMcp from '../src/components/editor/DesktopMcp.vue';
import { api, sseGet } from '../src/api.js';
import { desktopFiles } from '../src/lib/desktopFiles.js';
import { notifyAgentCompletion, notifyAgentQuestion } from '../src/lib/agentCompletionSound.js';
import { useProjectContext, useWorkspaceContext } from '../src/lib/projectContext.js';
import { saveWorkspaceSession } from '../src/lib/workspaceSession.js';
import { useAuthStore } from '../src/stores/auth.js';
import { useDesktopUpdatesStore } from '../src/stores/desktopUpdates.js';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));
vi.mock('../src/api.js', async original => ({ ...await original(), sseGet: vi.fn() }));
vi.mock('../src/lib/agentCompletionSound.js', async original => ({
  ...await original(), notifyAgentCompletion: vi.fn(), notifyAgentQuestion: vi.fn(),
}));

let pinia, app, root, router, workspace, editors, report, grant, follow, revision, get, activities;
let contexts, updates;
const workspacePath = '/api/desktop/mcp/workspace';
const projects = ['A', 'B'].map(publicId => ({ publicId, name: '论文 ' + publicId }));
const disabled = { enabled: false, mode: null, active: false };
const tick = () => vi.advanceTimersByTimeAsync(0);
const latest = () => report.mock.calls.at(-1)[0];
const editorView = {
  setup() {
    const context = useProjectContext();
    const { projectId, editor } = context;
    contexts[projectId] = context;
    workspace = useWorkspaceContext();
    editor.projectId = projectId;
    editor.myRole = 'owner';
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
  contexts = {};
  updates = { A: {}, B: {} };
  notifyAgentCompletion.mockClear();
  notifyAgentQuestion.mockClear();
  sseGet.mockReset().mockImplementation(() => new Promise(() => {}));
  activities = {};
  follow = { ...disabled, lockedProjects: [] };
  revision = { A: 0, B: 0 };
  report = vi.fn().mockResolvedValue({});
  grant = vi.fn();
  vi.spyOn(api, 'post').mockImplementation((path, body) =>
    path === workspacePath ? report(body) : grant(path, body));
  get = vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path.endsWith('/desktop-mcp')) {
      const id = path.split('/')[3];
      return { ...disabled, follow, revision: revision[id], activities: activities[id], ...updates[id] };
    }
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

it('sends one active file path per open project, excluding selections and uncreated files', async () => {
  await mount('/project/A');
  editors.A.openFile('chapters/绪论.tex');
  editors.A.selection = { text: 'private selection' };
  await visit('/project/B');
  editors.B.openFile('book.bib');
  await tick();
  expect(latest()).toEqual({ sequence: expect.any(Number), activeProjectId: 'B', openProjectIds: ['A', 'B'],
    activeFiles: { A: 'chapters/绪论.tex', B: 'book.bib' } });
  editors.B.diffReview = { filePath: 'virtual.tex', proposalId: 9, missing: true };
  editors.B.openFile('virtual.tex');
  await tick();
  expect(latest().activeFiles).toEqual({ A: 'chapters/绪论.tex' });
  editors.B.diffReview.missing = false;
  await tick();
  expect(latest().activeFiles.B).toBe('virtual.tex');
  await workspace.closeProject(projects[0]);
  await tick();
  expect(latest().activeFiles).toEqual({ B: 'virtual.tex' });
});

it('answers only explicit requests for the authorized, routed editor and stops immediately on revocation', async () => {
  const activeFile = 'main.tex';
  const request = { requestId: 'one', projectId: 'A', activeFile };
  const response = '/api/desktop/mcp/editor/response';
  const reply = () => grant.mock.calls.at(-1);
  const flush = vi.spyOn(desktopFiles, 'flush');
  vi.spyOn(desktopFiles, 'get').mockReturnValue({ refs: 1, dirty: true });
  grant.mockResolvedValue({ ok: true });
  function show(id, doc) {
    editors[id].openFile(activeFile);
    const state = EditorState.create({ doc, selection: { anchor: 0, head: doc.length } });
    contexts[id].runtime.register({ state }, { projectId: id, filePath: activeFile });
  }
  follow = { enabled: true, mode: 'read', active: true, lockedProjects: [] };
  await mount('/project/A');
  show('A', 'A 的未保存选区');
  await tick();
  expect(sseGet).not.toHaveBeenCalled();
  follow.extended = true;
  await vi.advanceTimersByTimeAsync(2500);
  expect(sseGet).toHaveBeenCalledOnce();
  expect(sseGet.mock.calls[0][0]).toBe('/api/desktop/mcp/editor/requests');
  expect(grant).not.toHaveBeenCalled();
  expect(JSON.stringify(report.mock.calls)).not.toContain('未保存选区');
  const [, readA] = sseGet.mock.calls[0];
  await readA(request);
  expect(reply()).toMatchObject([response, { requestId: 'one', projectId: 'A',
    context: { activeFile, unsaved: true, selection: { text: 'A 的未保存选区' } } }]);
  editors.A.openFile('other.tex');
  await readA(request);
  expect(reply()[1].context).toBeNull();
  await visit('/project/B');
  show('B', 'B 的未保存选区');
  const [, readB, { signal }] = sseGet.mock.calls.at(-1);
  await readB(request);
  expect(reply()).toEqual([response, { requestId: 'one', projectId: 'A', context: null }]);
  await readB({ ...request, projectId: 'B', requestId: 'two' });
  expect(reply()[1].context.selection.text).toBe('B 的未保存选区');
  expect(flush).not.toHaveBeenCalled();
  expect(JSON.stringify([report.mock.calls, localStorage, sessionStorage])).not.toContain('未保存选区');
  follow = { ...disabled, lockedProjects: [] };
  await vi.advanceTimersByTimeAsync(2500);
  expect(signal.aborted).toBe(true);
  grant.mockClear();
  await readB({ ...request, projectId: 'B' });
  expect(grant).not.toHaveBeenCalled();
});

it('reconnects a lost editor stream without replaying text and cancels retries outside the editor', async () => {
  follow = { enabled: true, mode: 'repair', active: true, extended: true, lockedProjects: [] };
  sseGet.mockRejectedValueOnce(new Error('stream disconnected')).mockResolvedValueOnce();
  await mount('/project/A');
  expect(sseGet).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2000);
  expect(sseGet).toHaveBeenCalledTimes(2);
  const { signal } = sseGet.mock.calls[1][2];
  await visit('/settings');
  expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(5000);
  expect(sseGet).toHaveBeenCalledTimes(2);
  expect(grant).not.toHaveBeenCalled();
});

it('requires separate opt-in for extended tools per scope and clears copies when permissions change', async () => {
  await mount('/project/A');
  await click('MCP 插件');
  const box = () => document.querySelector('input[name=mcp-extended]');
  expect(box().checked).toBe(false);
  expect(document.querySelector('.tool-notice')).toBeNull();
  box().click();
  await tick();
  expect(document.querySelector('.tool-notice').textContent).toContain('消耗已配置模型的额度');
  expect(document.querySelector('.tool-notice').textContent).toContain('按需读取当前源码选区和未保存的上下文');
  expect(document.querySelector('.tool-notice').textContent).not.toContain('安装依赖');
  grant.mockImplementationOnce(async () => {
    follow = { enabled: true, mode: 'read', active: false, extended: true, lockedProjects: [] };
    return { ...disabled, follow, revision: 0, config: { mcpServers: { corelatex: {} } } };
  });
  await click('开启自动跟随');
  expect(grant).toHaveBeenCalledWith('/api/projects/A/desktop-mcp?scope=follow', { mode: 'read', extended: true });
  expect(document.body.textContent).toContain('复制 MCP 配置');
  box().click();
  await tick();
  expect(document.querySelector('.tool-notice')).toBeTruthy();
  expect(document.body.textContent).not.toContain('复制 MCP 配置');
  expect(document.body.textContent).toContain('重置配置');
  document.querySelector('input[value=project]').click();
  await tick();
  expect(box().checked).toBe(false);
  document.querySelector('input[value=repair]').click();
  box().click();
  await tick();
  expect(document.querySelector('.tool-notice').textContent).toContain('脚本受系统设置限制');
  document.querySelector('input[value=follow]').click();
  await tick();
  expect(box().checked).toBe(true);
  expect(root.querySelector('.mcp-trigger').title).toContain('只读 · 完整工具');
  follow = { ...follow, extended: false };
  await vi.advanceTimersByTimeAsync(2500);
  expect(box().checked).toBe(false);
});

it('shows progress and answers only in the project of the waiting MCP task', async () => {
  follow = { enabled: true, mode: 'read', active: true, extended: true, lockedProjects: ['论文 A'] };
  await mount('/project/A');
  const task = { taskId: 'one', scope: 'follow', summary: '核对引用' };
  activities.A = [task];
  await vi.advanceTimersByTimeAsync(2500);
  expect(root.querySelector('.mcp-trigger').textContent).toContain('核对引用');
  expect(workspace.projects.value[0].busyLabel).toBe('MCP 执行中');
  await visit('/project/B');
  const prompt = { questionId: 'first', question: '参考文献格式？', options: ['APA', 'MLA'] };
  activities.A = [{ ...task, prompt }];
  editors.A.compile.status = 'running';
  await vi.advanceTimersByTimeAsync(2500);
  expect(workspace.projects.value.find(p => p.publicId === 'A')).toMatchObject({
    awaitingAnswer: true, busyLabel: '', statusLabel: 'MCP 等待回答',
  });
  expect(notifyAgentQuestion).toHaveBeenCalledWith({
    projectId: 'A', runId: 'mcp-one', questionId: 'first', live: true,
  });
  expect(root.querySelector('.mcp-trigger').textContent).not.toContain('待回答');
  await click('MCP 插件');
  expect(document.querySelector('.mcp-task')).toBeNull();
  await visit('/project/A');
  await click('MCP · 待回答');
  expect(document.querySelector('.mcp-task').textContent).toContain('参考文献格式？');
  expect(notifyAgentQuestion).toHaveBeenCalledOnce();
  grant.mockImplementationOnce(() => {
    activities.A = [{ ...task, prompt: { questionId: 'second', question: '作者姓名？' } }];
    return { ok: true };
  });
  await click('APA');
  expect(notifyAgentQuestion).toHaveBeenCalledTimes(2);
  expect(grant).toHaveBeenCalledWith('/api/projects/A/desktop-mcp/answer', { taskId: 'one', questionId: 'first', answer: 'APA' });
  const input = document.querySelector('.mcp-task textarea');
  input.value = '张三';
  input.dispatchEvent(new Event('input'));
  await vi.advanceTimersByTimeAsync(2500);
  expect(input.value).toBe('张三');
  grant.mockImplementationOnce(() => { activities.A = []; return { ok: true }; });
  await click('回答');
  expect(grant).toHaveBeenLastCalledWith('/api/projects/A/desktop-mcp/answer', { taskId: 'one', questionId: 'second', answer: '张三' });
  expect(workspace.projects.value.find(p => p.publicId === 'A').awaitingAnswer).toBe(false);
  expect(document.querySelector('.mcp-task')).toBeNull();
});

it('observes restored, never-mounted projects and retires their requests when the tab closes', async () => {
  follow = { enabled: true, mode: 'repair', active: true, lockedProjects: ['论文 B'] };
  saveWorkspaceSession(1, { projects, activeProjectId: 'A' });
  useAuthStore(pinia).user = { id: 1 };
  const task = { taskId: 'run', scope: 'follow', intent: 'read', goal: '核对来源' };
  activities.B = [{ ...task, prompt: { questionId: 'restored', question: '旧问题' } }];
  updates.B.recentTasks = [{ taskId: 'old', state: 'completed', summary: '历史摘要' }];
  await mount('/project/A');
  const project = () => workspace.projects.value.find(p => p.publicId === 'B');
  expect(editors.B).toBeUndefined();
  expect(project().awaitingAnswer).toBe(true);
  expect(notifyAgentQuestion).not.toHaveBeenCalled();
  expect(notifyAgentCompletion).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain('旧问题');
  activities.B = [task];
  await vi.advanceTimersByTimeAsync(2500);
  expect(project().busyLabel).toBe('MCP 执行中');
  activities.B = [{ ...task, prompt: { questionId: 'live', question: '新问题' } }];
  await vi.advanceTimersByTimeAsync(2500);
  expect(notifyAgentQuestion).toHaveBeenCalledOnce();
  expect(project().statusLabel).toBe('MCP 等待回答');

  activities.B = [];
  updates.B.recentTasks = [{ ...task, state: 'completed', summary: '后台核查结果' }, ...updates.B.recentTasks];
  await vi.advanceTimersByTimeAsync(7500);
  expect(project()).toMatchObject({ awaitingAnswer: false, busyLabel: '', unreadCompletion: true });
  expect(notifyAgentCompletion).toHaveBeenCalledWith({
    projectId: 'B', runId: 'mcp-run', state: 'completed', live: true,
  });
  expect(JSON.stringify([pinia.state.value, sessionStorage, localStorage, report.mock.calls])).not.toContain('后台核查结果');
  expect(root.querySelector('.mcp-trigger').title).not.toContain('后台核查结果');
  await visit('/project/B');
  expect(project().unreadCompletion).toBe(false);
  await click('MCP 插件');
  expect(document.querySelector('.mcp-result').textContent).toContain('后台核查结果');
  expect(notifyAgentCompletion).toHaveBeenCalledOnce();
  await workspace.closeProject(projects[1]);
  await tick();
  get.mockClear();
  await vi.advanceTimersByTimeAsync(5000);
  expect(get.mock.calls.some(([path]) => path === '/api/projects/B/desktop-mcp')).toBe(false);
});

it('distinguishes fast completions from interruption, revocation and review notifications', async () => {
  follow = { enabled: true, mode: 'repair', active: true, lockedProjects: [] };
  await mount('/project/A');
  await visit('/project/B');
  const project = () => workspace.projects.value.find(p => p.publicId === 'A');
  const recent = state => ({ taskId: state, state, summary: '结果' });
  updates.A.recentTasks = ['cancelled', 'disconnected', 'discarded'].map(recent);
  await vi.advanceTimersByTimeAsync(2500);
  expect(notifyAgentCompletion).not.toHaveBeenCalled();
  expect(project().unreadCompletion).toBe(false);
  updates.A.recentTasks = [recent('review_ready'), ...updates.A.recentTasks];
  await vi.advanceTimersByTimeAsync(2500);
  expect(notifyAgentCompletion).toHaveBeenCalledOnce();
  expect(project().unreadCompletion).toBe(false);
  updates.A.recentTasks = [recent('completed'), ...updates.A.recentTasks];
  await vi.advanceTimersByTimeAsync(5000);
  expect(project().unreadCompletion).toBe(true);
  expect(notifyAgentCompletion).toHaveBeenCalledTimes(2);
  follow = { ...disabled, lockedProjects: [] };
  updates.A.recentTasks = [];
  await vi.advanceTimersByTimeAsync(2500);
  expect(notifyAgentCompletion).toHaveBeenCalledTimes(2);
});

it('refreshes only changed workspace and memory views, coalescing slow memory responses and retrying failures', async () => {
  follow = { enabled: true, mode: 'repair', active: true, lockedProjects: [] };
  updates.A = { workspaceRevision: 1, memoryRevision: 3 };
  await mount('/project/A');
  const agent = contexts.A.agent;
  agent.projectId = 'A';
  const slow = Promise.withResolvers();
  const memories = vi.spyOn(agent, 'loadMemories').mockReturnValueOnce(slow.promise)
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
  const reviews = vi.spyOn(editors.A, 'loadPendingChangesets');
  const workspaceChange = vi.spyOn(editors.A, 'markWorkspaceChanged');
  await visit('/project/B');
  await vi.advanceTimersByTimeAsync(2500);
  expect(memories).not.toHaveBeenCalled();
  expect(workspaceChange).not.toHaveBeenCalled();
  updates.A = { workspaceRevision: 2, memoryRevision: 4 };
  await vi.advanceTimersByTimeAsync(2500);
  updates.A.memoryRevision++;
  await vi.advanceTimersByTimeAsync(2500);
  expect(memories).toHaveBeenCalledOnce();
  expect(memories).toHaveBeenCalledWith('A');
  slow.resolve([]);
  await tick();
  expect(memories).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(memories).toHaveBeenCalledTimes(3);
  expect(workspaceChange).toHaveBeenCalledOnce();
  expect(editors.B.workspaceVersion).toBe(0);
  expect(reviews).not.toHaveBeenCalled();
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
