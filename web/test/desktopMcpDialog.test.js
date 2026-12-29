// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import { api } from '../src/api.js';
import { useEditorStore } from '../src/stores/editor.js';
import DesktopMcp from '../src/components/editor/DesktopMcp.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));

const disabled = { enabled: false, active: false, mode: null };
const query = selector => document.querySelector(selector);
const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text);
async function click(target) {
  expect(target?.disabled).toBe(false);
  target.click();
  await vi.advanceTimersByTimeAsync(0);
}

let app, root, pinia, editor, status, writeText;
beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement('div');
  document.body.append(root);
  pinia = createPinia();
  editor = useEditorStore(pinia);
  editor.projectId = 'abc';
  editor.project = { publicId: 'abc', name: '论文'.repeat(80) };
  status = { ...disabled, revision: 0, follow: { ...disabled, lockedProjects: [] } };
  vi.spyOn(api, 'get').mockImplementation(async path => {
    if (path === '/api/projects/abc/desktop-mcp') return status;
    if (path.endsWith('/changesets?status=pending')) return { changesets: [] };
    throw new Error(path);
  });
  writeText = vi.fn().mockRejectedValue(new Error('Clipboard unavailable'));
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  app = createApp(DesktopMcp).use(pinia).use(ElementPlus);
  app.mount(root);
});
afterEach(() => {
  app.unmount();
  root.remove();
  disposePinia(pinia);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps permissions visible with setup collapsed and reveals the URL if copying fails', async () => {
  await click(button('MCP 插件'));
  expect(query('.project').title).toBe(editor.project.name);
  expect(query('details').open).toBe(false);
  expect(query('fieldset p').textContent).toContain('所有已打开的项目');
  expect(query('.privacy').textContent).toContain('模型服务');
  expect(button('复制地址').closest('details')).toBeNull();
  await click(button('复制地址'));
  expect(query('details').open).toBe(true);
  expect(query('details code').textContent).toBe(writeText.mock.calls[0][0]);
  expect(query('[role=alert]').textContent).toContain('手动复制');
});

it('keeps the live follow grant visible when switching to a read-only project grant', async () => {
  Object.assign(status, { enabled: true, mode: 'read' });
  Object.assign(status.follow, { enabled: true, active: true, mode: 'repair' });
  editor.readOnly = true;
  await click(button('MCP 插件'));
  expect(query('.review').textContent).toContain('逐条审阅');
  expect(query('.review').textContent).toContain('共享宏包');
  expect(query('input[name=mcp-mode]')).toBeNull();
  expect(button('重置配置')).toBeUndefined();
  expect(button('撤销自动跟随')).toBeTruthy();
  await click(query('input[value=project]'));
  expect(query('fieldset p').textContent).toContain('自动跟随仍有效');
  expect(query('.review')).toBeNull();
  expect(query('.el-dialog__footer').textContent).toContain('未提交的草稿将丢失');
  expect(button('撤销授权')).toBeTruthy();
});

it('warns before revoking a newly issued grant and clears visible credentials on mode changes', async () => {
  vi.spyOn(api, 'post').mockImplementationOnce(async () => {
    Object.assign(status.follow, { enabled: true, mode: 'read' });
    return { ...status, config: { mcpServers: { corelatex: { token: 'private-key' } } } };
  });
  await click(button('MCP 插件'));
  await click(button('开启自动跟随'));
  expect(query('.warning').textContent).toContain('撤销会断开连接');
  expect(query('.warning').textContent).not.toContain('重置');
  await click(button('复制 MCP 配置'));
  const field = query('textarea');
  expect(field.value).toContain('private-key');
  await click(query('input[value=repair]'));
  expect(field.value).toBe('');
  expect(query('.warning').textContent).toContain('重置或撤销');
  expect(query('[role=alert]')).toBeNull();
  await click(query('input[value=read]'));
  expect(query('textarea')).toBeNull();
  expect(button('复制 MCP 配置')).toBeTruthy();
});
