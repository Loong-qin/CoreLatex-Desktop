// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import ElementPlus from 'element-plus';
import { api } from '../src/api.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import { runtimeSettings, useDesktopTexStore, useProjectTex, versionLabel } from '../src/stores/desktopTex.js';
import DesktopCompileMenu from '../src/components/editor/DesktopCompileMenu.vue';
import DesktopPythonPackages from '../src/components/editor/DesktopPythonPackages.vue';
import DesktopRuntime from '../src/components/DesktopRuntime.vue';

const engines = ['pdflatex', 'xelatex', 'lualatex'];
const edition = (version, installed = true) => ({
  version, enabled: true, installed, available: installed, downloadable: version !== 'system',
  detectedVersion: version === 'system' ? '2025' : version, engines: installed ? engines : [],
  label: '内置版本', warning: '兼容性说明', downloadBytes: 100,
});
const freshVersions = () => ['2024', 'system', '2026'].map(version =>
  ({ ...edition(version, false), downloadable: true, detectedVersion: null }));
const freshDesktop = () => ({ engines: [], isolation: true, tools: { python: { state: 'idle' }, poppler: { state: 'idle' } } });
let app, pinia;
afterEach(() => {
  app?.unmount();
  disposePinia(pinia);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mount(component, versions, projectVersion, desktop = { engines, python: true }) {
  pinia = createPinia();
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: DesktopCompileMenu },
    { path: '/settings', name: 'settings', component: DesktopRuntime },
  ] });
  await router.push(component === DesktopRuntime ? runtimeSettings(projectVersion) : '/');
  const editor = useEditorStore(pinia);
  editor.projectId = 'example';
  editor.project = { texVersion: projectVersion, compileEngine: 'xelatex' };
  vi.spyOn(api, 'get').mockImplementation(async path => path === '/api/tex/runtimes'
    ? { desktop, versions } : { installed: [] });
  if (component !== DesktopRuntime) await useDesktopTexStore(pinia).load();
  const root = document.createElement('div');
  app = createApp(component).use(pinia).use(router).use(ElementPlus);
  app.mount(root);
  await nextTick();
  return { root, editor };
}

it('shows only plain edition names, maps a pinned 2025 to system and can switch to 2024', async () => {
  const versions = [edition('2024'), edition('system'), edition('2026', false)];
  const { root, editor } = await mount(DesktopCompileMenu, versions, '2025');
  expect(versionLabel({ version: 'system' })).toBe('TeX Live 2025');
  expect([...root.querySelectorAll('.version strong')].map(el => el.textContent))
    .toEqual(['TeX Live 2024', 'TeX Live 2025', 'TeX Live 2026']);
  expect(root.querySelector('.version small, .compile-menu p')).toBeNull();
  expect(root.querySelector('[aria-pressed="true"].tex-switch').textContent).toBe('TeX Live 2025');
  expect(root.querySelector('header a').search).toContain('texVersion=2025');
  const save = vi.spyOn(editor, 'saveCompileSettings').mockResolvedValue();
  root.querySelector('[data-tex-version="2024"] button').click();
  expect(save).toHaveBeenCalledWith({ texVersion: '2024' });
});

it('keeps download progress, errors and retry available for 2024', async () => {
  const { root } = await mount(DesktopCompileMenu, [edition('2024', false), edition('system')], 'system');
  const post = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('下载失败'))
    .mockResolvedValueOnce({ state: 'downloading', received: 33, total: 100 });
  root.querySelector('.tex-download').click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toBe('下载失败'));
  expect(post.mock.calls[0][0]).toBe('/api/tex/runtimes/2024/download');
  expect(root.querySelector('.tex-download').textContent).toContain('重试下载');
  root.querySelector('.tex-download').click();
  await vi.waitFor(() => expect(root.querySelector('progress')?.value).toBe(33));
});

it.each([[undefined, 'system'], ['2025', 'system'], ['2024', '2024'], ['2026', 'system']])(
  'opens the package inventory for project preference %s using %s',
  async (preference, target) => {
    await mount(DesktopRuntime, [edition('2024'), edition('system'), edition('2026', false)], preference);
    await vi.waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/api/tex/runtimes/' + target + '/packages', expect.anything()));
  },
);

it('offers all three downloads on a fresh installation, including the selected 2025 runtime', async () => {
  const versions = freshVersions();
  const post = vi.spyOn(api, 'post').mockImplementationOnce(async () => {
    versions[1] = { ...edition('system'), downloadable: true };
    return { state: 'ready' };
  });
  const { root, editor } = await mount(DesktopCompileMenu, versions, '2025', freshDesktop());
  const { ready } = useProjectTex(editor);
  expect(ready.value).toBe(false);
  expect(root.querySelectorAll('.tex-download')).toHaveLength(3);
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(post).not.toHaveBeenCalled();
  root.querySelector('[aria-current="true"] .tex-download').click();
  await vi.waitFor(() => expect(ready.value).toBe(true));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/tex/runtimes/system/download', {}, expect.anything());
  expect(editor.project.texVersion).toBe('2025');
});

it.each([false, true])('only allows removal of a managed 2025 installation (downloadable=%s)', async downloadable => {
  const { root } = await mount(DesktopRuntime, [{ ...edition('system'), downloadable }], 'system');
  const remove = vi.spyOn(api, 'del').mockRejectedValueOnce(new Error('仍有项目使用该版本'));
  vi.spyOn(useUiStore(pinia), 'confirm').mockResolvedValueOnce(true);
  await vi.waitFor(() => expect(root.querySelector('.version .installed')).toBeTruthy());
  const button = root.querySelector('.tex-uninstall');
  expect(!!button).toBe(downloadable);
  if (downloadable) {
    button.click();
    await vi.waitFor(() => expect(root.querySelector('.version [role="alert"]')?.textContent).toContain('仍有项目'));
    expect(remove).toHaveBeenCalledWith('/api/tex/runtimes/system');
  }
});

it.each(['python', 'poppler'])('installs %s only on request and follows the download through retry and extraction', async tool => {
  const desktop = freshDesktop();
  const versions = freshVersions();
  const url = '/api/desktop/tools/' + tool + '/download';
  const post = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('网络错误'))
    .mockResolvedValueOnce({ state: 'downloading', received: 21, total: 100 });
  const { root } = await mount(DesktopRuntime, versions, 'system', desktop);
  const row = () => root.querySelector('[data-tool="' + tool + '"]');
  await vi.waitFor(() => expect(row()?.querySelector('button')).toBeTruthy());
  expect(post).not.toHaveBeenCalled();
  expect(api.get.mock.calls.map(([path]) => path)).toEqual(['/api/tex/runtimes']);
  row().querySelector('button').click();
  await vi.waitFor(() => expect(row().querySelector('[role="alert"]')?.textContent).toBe('网络错误'));
  vi.useFakeTimers();
  api.get.mockResolvedValueOnce({ state: 'extracting' }).mockImplementationOnce(async () => {
    desktop.tools[tool] = { state: 'ready' };
    return { state: 'ready' };
  });
  row().querySelector('button').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(row().querySelector('progress').value).toBe(21);
  await vi.advanceTimersByTimeAsync(1000);
  expect(row().textContent).toContain('解压安装');
  await vi.advanceTimersByTimeAsync(1000);
  expect(row().textContent).toContain('已安装');
  expect(post.mock.calls.map(([path]) => path)).toEqual([url, url]);
  expect(api.get.mock.calls.map(([path]) => path)).toEqual(['/api/tex/runtimes', url, url, '/api/tex/runtimes']);
});

it('allows local TeX package filtering without Python and prevents online package operations', async () => {
  const { root } = await mount(DesktopRuntime, [edition('system')], 'system', freshDesktop());
  await vi.waitFor(() => expect(root.querySelector('.package-form input')).toBeTruthy());
  const input = root.querySelector('.package-form input');
  input.value = 'cleveref';
  input.dispatchEvent(new Event('input'));
  await nextTick();
  expect(input.disabled).toBe(false);
  expect(root.querySelectorAll('.package-form button:disabled')).toHaveLength(2);
  expect(api.get.mock.calls.map(([path]) => path)).toContain('/api/tex/runtimes/system/packages');
});

it('offers Python before reading project dependencies and refreshes them after installation', async () => {
  const desktop = freshDesktop();
  const { editor } = await mount(DesktopPythonPackages, freshVersions(), 'system', desktop);
  const post = vi.spyOn(api, 'post').mockImplementationOnce(async () => {
    desktop.tools.python = { state: 'ready' };
    return { state: 'ready' };
  });
  editor.pythonPackagesOpen = true;
  const download = () => document.querySelector('.python-packages [data-tool="python"] button');
  await vi.waitFor(() => expect(download()).toBeTruthy());
  expect(api.get.mock.calls.map(([path]) => path)).toEqual(['/api/tex/runtimes']);
  expect(post).not.toHaveBeenCalled();
  download().click();
  await vi.waitFor(() => expect(api.get).toHaveBeenCalledWith('/api/projects/example/python/packages', expect.anything()));
});
