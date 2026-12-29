// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, ref } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import { routerKey } from 'vue-router';
import ElementPlus from 'element-plus';
import { pendingProjectEdits } from '#editor-files';
import { api, ssePost } from '../src/api.js';
import AgentPanel from '../src/components/editor/AgentPanel.vue';
import { composerDrafts, composerDraftScope } from '../src/lib/agentComposerDrafts.js';
import { PROJECT_CONTEXT } from '../src/lib/projectContext.js';
import { useAgentStore } from '../src/stores/agent.js';
import { useAuthStore } from '../src/stores/auth.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => ({ pendingProjectEdits: vi.fn(), collaboration: null, desktopFiles: null }));
vi.mock('../src/api.js', async original => ({ ...await original(), ssePost: vi.fn() }));

const projectId = 'alpha';
const button = () => root.querySelector('.composer-actions .optimize-layout');
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick(); };
let app, pinia, root, editor, agent, active, composer;

beforeEach(async () => {
  vi.clearAllMocks();
  pinia = createPinia();
  useAuthStore(pinia).user = { id: 42 };
  editor = useEditorStore(pinia);
  editor.projectId = projectId;
  editor.project = { mainFile: 'paper.tex' };
  editor.activeFile = 'fig/chart.pdf';
  editor.sidebar = 'agent';
  agent = useAgentStore(pinia);
  agent.setProject(projectId);
  agent.settings = { hasKey: true, model: 'test', activeModelId: 'selected' };
  agent.chats = [{ id: 1 }, { id: 2 }];
  agent.activeChatId = 2;
  vi.spyOn(agent, 'loadSettings').mockResolvedValue(agent.settings);
  vi.spyOn(agent, 'loadChat').mockResolvedValue();
  vi.spyOn(editor, 'reconcileChangeset').mockResolvedValue();
  vi.spyOn(useUiStore(pinia), 'error').mockImplementation(() => {});
  vi.spyOn(api, 'post').mockRejectedValue(new Error('Unexpected write'));
  ssePost.mockImplementation(async (_, __, dispatch) => dispatch({ type: 'done', state: 'completed' }));
  composer = composerDrafts.get(composerDraftScope(42, projectId));
  active = ref(true);
  root = document.createElement('div');
  app = createApp(AgentPanel).use(pinia).use(ElementPlus).provide(routerKey, {})
    .provide(PROJECT_CONTEXT, { projectId, editor, agent, active });
  app.mount(root);
  await flush();
  expect(button()?.disabled).toBe(false);
});

afterEach(() => {
  app.unmount();
  composerDrafts.clearAccount(42);
  disposePinia(pinia);
  vi.restoreAllMocks();
  localStorage.clear();
});

it('sends one layout request in the active chat after a preview and leaves the composer and selection untouched', async () => {
  agent.messages = [{ id: 7, role: 'assistant', runState: 'completed', content: '已完成试编译。',
    steps: [{ type: 'tool', name: 'compile_and_preview', status: 'end' }] }];
  editor.selection = { file: 'paper.tex', text: '选区', startLine: 3, endLine: 4 };
  composer.text = '尚未发送的下一条指令';
  composer.attachments = [{ kind: 'file', name: 'notes.txt', base64: 'YWJj' }];
  await nextTick();
  expect(button().textContent.trim()).toBe('优化排版');
  expect(ssePost).not.toHaveBeenCalled();
  button().click();
  button().click();
  await flush();
  expect(ssePost).toHaveBeenCalledOnce();
  const [path, body] = ssePost.mock.calls[0];
  expect(path).toBe('/api/projects/alpha/agent/chat');
  expect(body).toEqual({ requestId: expect.any(String), chatId: 2, modelId: 'selected',
    currentFile: 'paper.tex', message: expect.any(String) });
  for (const term of ['最新草稿', '图表独占整页', '没有正文', '留白', '分页', '模板', '局部', '原文和数据',
    '清晰可读', '先征得我的同意', '试编译', '复核', '审查']) expect(body.message).toContain(term);
  expect(body.message).not.toContain(composer.text);
  expect(root.querySelector('textarea').value).toBe('尚未发送的下一条指令');
  expect(root.querySelector('.attach-chip').textContent).toContain('notes.txt');
  expect(root.querySelector('.sel-chip').getAttribute('aria-pressed')).toBe('true');
  expect(api.post).not.toHaveBeenCalled();
});

it('cannot start a task from an inactive, busy or read-only panel', async () => {
  for (const [owner, key, value] of [
    [active, 'value', false], [agent, 'projectId', 'elsewhere'], [agent, 'activeChatId', null],
    [editor, 'readOnly', true], [editor, 'myRole', 'viewer'], [editor, 'reviewMode', true],
    [editor, 'reviewBusy', true], [editor.compile, 'status', 'running'], [agent, 'chatSwitching', true],
    [agent, 'resetting', true], [agent, 'compacting', true], [agent, 'cancelling', true],
    [agent, 'sendingInput', true], [agent, 'pendingQuestion', { question: '请选择' }], [agent, 'streaming', true],
  ]) {
    const previous = owner[key];
    owner[key] = value;
    await nextTick();
    expect(button()?.disabled ?? true, key).toBe(true);
    button()?.click();
    owner[key] = previous;
    await nextTick();
  }
  expect(pendingProjectEdits).not.toHaveBeenCalled();
  expect(ssePost).not.toHaveBeenCalled();
});

it.each(['chat', 'project', 'permissions'])('abandons a request when %s changes during an outstanding save', async change => {
  let saved;
  pendingProjectEdits.mockReturnValueOnce(new Promise(resolve => { saved = resolve; }));
  button().click();
  await nextTick();
  expect(button().disabled).toBe(true);
  expect(pendingProjectEdits).toHaveBeenCalledWith(projectId);
  if (change === 'chat') agent.activeChatId = 1;
  if (change === 'project') active.value = false;
  if (change === 'permissions') editor.readOnly = true;
  saved();
  await flush();
  expect(ssePost).not.toHaveBeenCalled();
  expect(agent.messages).toEqual([]);
  expect(agent.streaming).toBe(false);
  expect(api.post).not.toHaveBeenCalled();
});
