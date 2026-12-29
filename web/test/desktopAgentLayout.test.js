// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, ref } from 'vue';
import { EditorState } from '@codemirror/state';
import { createEditorRuntime } from '../src/lib/editorRuntime.js';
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
const flush = async () => { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick(); };
let app, pinia, root, editor, agent, composer;

beforeEach(async () => {
  vi.clearAllMocks();
  pinia = createPinia();
  useAuthStore(pinia).user = { id: 42 };
  editor = useEditorStore(pinia);
  editor.projectId = projectId;
  editor.project = { mainFile: 'paper.tex' };
  editor.activeFile = 'chapter.tex';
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
  const runtime = createEditorRuntime();
  const state = EditorState.create({ doc: '标题\n段落', selection: { anchor: 3, head: 5 } });
  runtime.register({ state }, { projectId, filePath: editor.activeFile });
  root = document.createElement('div');
  app = createApp(AgentPanel).use(pinia).use(ElementPlus).provide(routerKey, {})
    .provide(PROJECT_CONTEXT, { projectId, editor, agent, runtime, active: ref(true) });
  app.mount(root);
  await flush();
  expect(root.querySelector('.composer-actions .send')).toBeTruthy();
});

afterEach(() => {
  app.unmount();
  composerDrafts.clearAccount(42);
  disposePinia(pinia);
  vi.restoreAllMocks();
  localStorage.clear();
});

it('keeps compile guidance in the editable composer and waits for an explicit send', async () => {
  const starter = [...root.querySelectorAll('.starter-chip')].find(el => el.textContent === '编译并排错');
  starter.click();
  await nextTick();
  expect(root.querySelector('textarea').value).toContain('排版警告');
  expect(root.querySelector('.composer-actions .send').disabled).toBe(false);
  expect(root.querySelector('.optimize-layout')).toBeNull();
  expect(pendingProjectEdits).not.toHaveBeenCalled();
  expect(ssePost).not.toHaveBeenCalled();
});

it('sends a typed layout request through ordinary chat with the current source and selection', async () => {
  agent.messages = [{ id: 7, role: 'assistant', runState: 'completed', content: '已完成试编译。',
    steps: [{ type: 'tool', name: 'compile_and_preview', status: 'end' }] }];
  editor.selection = { file: editor.activeFile, text: '段落', startLine: 2, endLine: 2 };
  composer.text = '请优化排版，处理图表分页。';
  await nextTick();
  expect([...root.querySelectorAll('button')].map(el => el.textContent.trim())).not.toContain('优化排版');
  expect(root.querySelector('.sel-chip').getAttribute('aria-pressed')).toBe('true');
  expect(ssePost).not.toHaveBeenCalled();
  root.querySelector('.composer-actions .send').click();
  await flush();
  expect(pendingProjectEdits).toHaveBeenCalledWith(projectId);
  expect(ssePost).toHaveBeenCalledOnce();
  const [path, body] = ssePost.mock.calls[0];
  expect(path).toBe('/api/projects/alpha/agent/chat');
  expect(body).toMatchObject({ chatId: 2, modelId: 'selected', currentFile: 'chapter.tex',
    message: '> **选中内容** · chapter.tex（第 2 行）\n\n请优化排版，处理图表分页。',
    selection: { file: 'chapter.tex', text: '段落', startLine: 2, endLine: 2 } });
  expect(api.post).not.toHaveBeenCalled();
});
