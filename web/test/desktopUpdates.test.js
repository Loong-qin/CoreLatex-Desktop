// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ElementPlus from 'element-plus';
import { api } from '../src/api.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import { updateSettings, useDesktopUpdatesStore } from '../src/stores/desktopUpdates.js';
import App from '../src/App.vue';
import ProjectsView from '../src/views/ProjectsView.vue';
import EditorView from '../src/views/EditorView.vue';
import SettingsView from '../src/views/SettingsView.vue';
import DesktopUpdates from '../src/components/DesktopUpdates.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));
vi.mock('../src/components/editor/CodeEditor.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/AgentPanel.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/RightDrawer.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/WorkspacePanel.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/FileTree.vue', () => ({ default: () => null }));
vi.mock('../src/components/editor/OutlinePanel.vue', () => ({ default: () => null }));

const endpoint = '/api/desktop/updates';
const release = {
  state: 'available', currentVersion: '1.3.4', latestVersion: '1.3.5', available: true,
  publishedAt: '2026-11-30T06:00:00.000Z',
  releaseUrl: 'https://github.com/Loong-qin/CoreLatex-Desktop/releases/tag/v1.3.5',
  notes: '修复预览问题\n<img src="no-remote-load">', received: 0, total: 100, error: '',
};
const transfer = { ...release, state: 'downloading', received: 33 };
const ready = { ...release, state: 'ready', received: 100 };
const current = { ...release, state: 'current', currentVersion: release.latestVersion, available: false };
let app, root, router, pinia, updates, get, post;

beforeEach(() => {
  pinia = createPinia();
  updates = useDesktopUpdatesStore(pinia);
  get = vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === endpoint) return release;
    if (path.startsWith('/api/projects')) return { projects: [] };
    return {};
  });
  post = vi.spyOn(api, 'post').mockResolvedValue(release);
});
afterEach(() => {
  app?.unmount();
  app = null;
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(component = DesktopUpdates) {
  router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'projects', component: ProjectsView },
    { path: '/project/:id', name: 'editor', component: EditorView },
    { path: '/settings', name: 'settings', component: SettingsView, props: route => ({ selectedTab: route.query.tab }) },
  ] });
  await router.push(component === EditorView ? '/project/example' : '/');
  root = document.createElement('div');
  app = createApp(component).use(pinia).use(router).use(ElementPlus);
  app.mount(root);
  await nextTick();
}
const button = text => [...root.querySelectorAll('button')].find(el => el.textContent.trim() === text);

async function editAgentSettings() {
  await mount(App);
  await vi.waitFor(() => expect(root.querySelector('.update-notice a')).toBeTruthy());
  button('设置').click();
  await vi.waitFor(() => expect(button('智能体设置')).toBeTruthy());
  button('智能体设置').click();
  const toggle = () => root.querySelector('input[aria-label="中文注释支持"]');
  await vi.waitFor(() => expect(toggle()).toBeTruthy());
  toggle().click();
  await nextTick();
  return toggle();
}

it('keeps the embedded settings draft when the update notification cannot save it', async () => {
  const put = vi.spyOn(api, 'put').mockRejectedValueOnce(new Error('写入失败')).mockResolvedValue({});
  const error = vi.spyOn(useUiStore(pinia), 'error').mockImplementation(() => {});
  const toggle = await editAgentSettings();
  const checked = toggle.checked;
  root.querySelector('.update-notice a').click();
  await vi.waitFor(() => expect(error).toHaveBeenCalledWith('写入失败'));
  expect(router.currentRoute.value.fullPath).toBe('/');
  expect(root.contains(toggle)).toBe(true);
  expect(toggle.checked).toBe(checked);
  expect(root.querySelector('.side-nav .update-dot')).toBeTruthy();
  await router.push(updateSettings);
  expect(router.currentRoute.value.fullPath).toBe('/settings?tab=updates');
  expect(put).toHaveBeenCalledTimes(2);
  expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
});

it('saves newer edits made during a slow save before navigating to the update page', async () => {
  const first = Promise.withResolvers();
  const put = vi.spyOn(api, 'put').mockReturnValueOnce(first.promise).mockResolvedValue({});
  const toggle = await editAgentSettings();
  const navigation = router.push(updateSettings);
  await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  expect(router.currentRoute.value.fullPath).toBe('/');
  toggle.click();
  await nextTick();
  first.resolve({});
  await navigation;
  expect(router.currentRoute.value.fullPath).toBe('/settings?tab=updates');
  expect(put.mock.calls.map(([, body]) => body.chineseSupport)).toEqual([1, 0]);
});

it('blocks the host update flush on a failed autosave and allows a retry on the version tab', async () => {
  const put = vi.spyOn(api, 'put').mockRejectedValueOnce(new Error('写入失败')).mockResolvedValue({});
  vi.spyOn(useUiStore(pinia), 'error').mockImplementation(() => {});
  await editAgentSettings();
  button('版本与管理').click();
  await nextTick();
  expect(await window.corelatexFlush()).toBe(false);
  expect(await window.corelatexFlush()).toBe(true);
  expect(put).toHaveBeenCalledTimes(2);
});

it('reuses a successful startup check across tab visits and always honors a manual check', async () => {
  await mount(App);
  await vi.waitFor(() => expect(updates.info.state).toBe('available'));
  await vi.waitFor(() => expect(updates.checking).toBe(false));
  button('设置').click();
  await vi.waitFor(() => expect(button('版本与管理')).toBeTruthy());
  for (let visit = 0; visit < 2; visit++) {
    if (visit) {
      button('外观').click();
      await nextTick();
      expect(updates.viewing).toBe(false);
    }
    button('版本与管理').click();
    await vi.waitFor(() => expect(button('检查更新')?.disabled).toBe(false));
    expect(post).toHaveBeenCalledTimes(1);
  }
  post.mockResolvedValueOnce(current);
  button('检查更新').click();
  await vi.waitFor(() => expect(root.textContent).toContain('已是最新版本'));
  expect(post).toHaveBeenCalledTimes(2);
});

it('refreshes on a visit after five minutes and immediately after a failed check', async () => {
  vi.useFakeTimers();
  await updates.check();
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
  await updates.checkOnVisit();
  expect(post).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await updates.checkOnVisit();
  expect(post).toHaveBeenCalledTimes(2);
  post.mockRejectedValueOnce(new Error('离线'));
  await updates.check();
  await updates.checkOnVisit();
  expect(post).toHaveBeenCalledTimes(4);
  expect(updates.error).toBe('');
});

it('restores the previous badge at startup, keeps it after dismissal and errors, and retries on each failed visit', async () => {
  const check = Promise.withResolvers();
  post.mockReturnValueOnce(check.promise).mockResolvedValue({ ...release, state: 'error', error: '无法连接发布服务' });
  await mount(App);
  await vi.waitFor(() => expect(root.querySelector('.side-nav .update-dot')).toBeTruthy());
  expect(root.querySelector('.update-notice a').getAttribute('href')).toBe('/settings?tab=updates');
  root.querySelector('[aria-label="关闭更新提醒"]').click();
  check.reject(new Error('暂时离线'));
  await vi.waitFor(() => expect(updates.error).toBe('暂时离线'));
  expect(root.textContent).not.toContain('暂时离线');
  expect(root.querySelector('.update-notice')).toBeNull();
  expect(root.querySelector('.side-nav .update-dot')).toBeTruthy();
  button('设置').click();
  await vi.waitFor(() => expect(button('版本与管理')?.querySelector('.update-dot')).toBeTruthy());
  button('版本与管理').click();
  await vi.waitFor(() => expect(root.querySelector('.desktop-updates [role="alert"]')?.textContent).toContain('无法连接发布服务'));
  expect(post).toHaveBeenCalledTimes(2);
  button('外观').click();
  await nextTick();
  button('版本与管理').click();
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(3));
  expect(root.querySelectorAll('.update-dot')).toHaveLength(2);
  post.mockResolvedValue(current);
  button('重新检查').click();
  await vi.waitFor(() => expect(root.textContent).toContain('已是最新版本'));
  expect(root.querySelector('.update-dot')).toBeNull();
  expect(post.mock.calls.map(([path]) => path)).toEqual(Array(4).fill(endpoint + '/check'));
});

it.each([null, '2026-12-01T00:10:20.000Z'])('shows only the publication date when checkedAt is %s', async checkedAt => {
  get.mockResolvedValueOnce({ ...release, checkedAt });
  post.mockResolvedValueOnce({ ...release, checkedAt });
  await mount();
  await vi.waitFor(() => expect(button('检查更新')?.disabled).toBe(false));
  expect(root.textContent).not.toMatch(/上次检查|暂无记录/);
  expect([...root.querySelectorAll('time')].map(time => time.dateTime)).toEqual([release.publishedAt]);
});

it('opens the version tab from the non-blocking notice and keeps the release notes inert', async () => {
  await mount(App);
  await vi.waitFor(() => expect(root.querySelector('.update-notice a')).toBeTruthy());
  root.querySelector('.update-notice a').click();
  await vi.waitFor(() => expect(root.querySelector('.desktop-updates')).toBeTruthy());
  expect(router.currentRoute.value.query).toEqual(updateSettings.query);
  expect(root.textContent).toContain('1.3.4');
  expect(root.textContent).toContain('1.3.5');
  expect(root.textContent).toContain('2026年');
  expect(root.textContent).toContain(release.notes);
  expect(root.querySelector('.release-notes img')).toBeNull();
  expect(root.querySelector('.desktop-updates a').href).toBe(release.releaseUrl);
  expect(root.querySelector('.settings-nav .update-dot')).toBeTruthy();
});

it('shows the same update on the editor application settings button, separate from project settings', async () => {
  vi.spyOn(useEditorStore(pinia), 'init').mockResolvedValue(false);
  await mount(EditorView);
  const settings = root.querySelector('[aria-label="应用设置"]');
  expect(settings.querySelector('.update-dot')).toBeNull();
  await updates.check();
  await nextTick();
  expect(settings.querySelector('.update-dot')).toBeTruthy();
  expect(root.querySelector('[aria-label="项目设置"] .update-dot')).toBeNull();
  settings.click();
  await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/settings?tab=updates'));
});

it('keeps an offline cached version visible and waits for fresh download metadata', async () => {
  const cached = { ...release, state: 'idle', total: 0, notes: '', publishedAt: null };
  get.mockResolvedValueOnce(cached);
  post.mockResolvedValueOnce({ ...cached, state: 'error', error: '离线' });
  await mount();
  await vi.waitFor(() => expect(root.textContent).toContain('请联网重新检查'));
  expect(updates.available).toBe(true);
  expect(button('重试下载')).toBeUndefined();
  await updates.download();
  expect(post).toHaveBeenCalledTimes(1);
  button('重新检查').click();
  await vi.waitFor(() => expect(button('下载更新')?.disabled).toBe(false));
});

it('does not announce an already installed cached version even if the first network check fails', async () => {
  get.mockImplementation(async path => path === endpoint
    ? { ...current, state: 'idle', available: true }
    : path.startsWith('/api/projects') ? { projects: [] } : {});
  post.mockRejectedValue(new Error('离线'));
  await mount(App);
  await vi.waitFor(() => expect(updates.error).toBe('离线'));
  expect(root.querySelector('.update-notice, .update-dot')).toBeNull();
});

it('merges simultaneous checks, retries online and every six hours, and stops on disposal', async () => {
  vi.useFakeTimers();
  updates.start();
  updates.start();
  window.dispatchEvent(new Event('online'));
  await Promise.all([updates.check(), updates.check()]);
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(1);
  post.mockRejectedValueOnce(new Error('离线'));
  await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
  expect(post).toHaveBeenCalledTimes(2);
  expect(updates.available).toBe(true);
  expect(updates.error).toBe('离线');
  post.mockResolvedValue(current);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  expect(updates.available).toBe(false);
  expect(updates.error).toBe('');
  updates.stop();
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
  expect(post).toHaveBeenCalledTimes(3);
});

it('allows download retry, reports progress and discards an old poll after cancellation', async () => {
  vi.useFakeTimers();
  await mount();
  await vi.advanceTimersByTimeAsync(0);
  post.mockRejectedValueOnce(new Error('下载失败')).mockResolvedValueOnce(transfer);
  button('下载更新').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(root.querySelector('[role="alert"]').textContent).toContain('下载失败');
  button('重试下载').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(root.querySelector('progress').value).toBe(33);
  expect(root.textContent).toContain('33%');
  const poll = Promise.withResolvers();
  get.mockReturnValueOnce(poll.promise);
  await vi.advanceTimersByTimeAsync(1000);
  button('取消下载').click();
  await vi.advanceTimersByTimeAsync(0);
  poll.resolve(ready);
  await vi.advanceTimersByTimeAsync(2000);
  expect(root.querySelector('progress')).toBeNull();
  expect(button('下载更新')).toBeTruthy();
  expect(get).toHaveBeenCalledTimes(2);
  expect(post.mock.calls.map(([path]) => path)).toEqual(['check', 'download', 'download', 'cancel'].map(item => endpoint + '/' + item));
});

it('resumes monitoring an active transfer, keeps progress on read errors and finishes off the settings page', async () => {
  vi.useFakeTimers();
  get.mockResolvedValueOnce(transfer).mockRejectedValueOnce(new Error('读取失败')).mockResolvedValueOnce(ready);
  updates.start();
  await mount();
  await vi.advanceTimersByTimeAsync(1000);
  expect(root.querySelector('progress').value).toBe(33);
  expect(updates.error).toBe('读取失败');
  app.unmount();
  app = null;
  await vi.advanceTimersByTimeAsync(5000);
  expect(updates.ready).toBe(true);
  expect(updates.error).toBe('');
  expect(post).not.toHaveBeenCalled();
});

it('requires WebView and explicit confirmation for the same ready version before sending only the install intent', async () => {
  post.mockResolvedValue(ready);
  await mount();
  await vi.waitFor(() => expect(button('退出并安装')?.disabled).toBe(false));
  const confirm = vi.spyOn(useUiStore(pinia), 'confirm');
  button('退出并安装').click();
  await nextTick();
  expect(confirm).not.toHaveBeenCalled();
  expect(root.querySelector('[role="alert"]').textContent).toContain('GitHub');
  const postMessage = vi.fn();
  vi.stubGlobal('chrome', { webview: { postMessage } });
  confirm.mockResolvedValueOnce(false);
  button('退出并安装').click();
  await nextTick();
  await vi.waitFor(() => expect(button('退出并安装').disabled).toBe(false));
  expect(postMessage).not.toHaveBeenCalled();
  const response = Promise.withResolvers();
  confirm.mockReturnValueOnce(response.promise);
  button('退出并安装').click();
  expect(confirm).toHaveBeenCalledTimes(2);
  updates.info = { ...ready, latestVersion: '1.3.6' };
  response.resolve(true);
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('更新状态已变化'));
  expect(postMessage).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(true);
  button('退出并安装').click();
  await vi.waitFor(() => expect(postMessage.mock.calls).toEqual([['install-update']]));
});
it('retries a transient failed startup check while the settings page stays closed', async () => {
  vi.useFakeTimers();
  get.mockResolvedValueOnce({ ...release, state: 'idle', available: false, latestVersion: null });
  post.mockResolvedValueOnce({ ...release, state: 'error', available: false, latestVersion: null, error: 'timeout' });
  post.mockResolvedValueOnce(release);
  const updates = useDesktopUpdatesStore();
  updates.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(updates.available).toBe(false);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(updates.available).toBe(true);
  expect(post).toHaveBeenCalledTimes(2);
  updates.stop();
});
