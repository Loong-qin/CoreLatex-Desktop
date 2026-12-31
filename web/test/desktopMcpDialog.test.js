// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from 'vue';
import { createPinia, disposePinia } from 'pinia';
import ElementPlus from 'element-plus';
import { api } from '../src/api.js';
import { useEditorStore } from '../src/stores/editor.js';
import { useUiStore } from '../src/stores/ui.js';
import DesktopMcp from '../src/components/editor/DesktopMcp.vue';

vi.mock('../src/lib/platform.js', () => ({ DESKTOP: true }));
vi.mock('#editor-files', () => import('../src/lib/desktopFiles.js'));

const disabled = { enabled: false, active: false, mode: null };
const query = selector => document.querySelector(selector);
const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text);
const tick = () => vi.advanceTimersByTimeAsync(0);
async function click(target) {
  expect(target?.disabled).toBe(false);
  target.click();
  await tick();
}

const task = { taskId: 'one', scope: 'follow', intent: 'repair', goal: '修复引用', canCancel: true, pendingFiles: 2 };
const prompt = { questionId: 'first', question: '请选择格式。'.repeat(120), options: ['APA', 'MLA'] };
async function openTasks(activities, recentTasks = []) {
  Object.assign(status.follow, { enabled: true, mode: 'repair', extended: true, active: true });
  Object.assign(status, { activities, recentTasks });
  await tick();
  await click(query('.mcp-trigger'));
  expect(button('授权与接入')).toBeTruthy();
  expect(button('重置配置')).toBeUndefined();
}

let app, root, pinia, editor, status, writeText;
beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement('div');
  document.body.append(root);
  pinia = createPinia();
  vi.spyOn(useUiStore(pinia), 'toast').mockImplementation(() => {});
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

it('keeps both guides collapsed until requested and the URL selectable when copying fails', async () => {
  await click(button('MCP 插件'));
  expect(query('.project').title).toBe(editor.project.name);
  const access = button('权限说明'), setup = button('接入与示例');
  const panel = tab => document.getElementById(tab.getAttribute('aria-controls'));
  expect(panel(access).style.display).toBe('none');
  expect(panel(setup).style.display).toBe('none');
  expect(query('fieldset p').textContent).toContain('所有已打开的项目');
  expect(query('.privacy').textContent).toContain('模型服务');
  await click(access);
  expect(access.getAttribute('aria-expanded')).toBe('true');
  await click(setup);
  expect(access.getAttribute('aria-expanded')).toBe('false');
  expect(panel(access).style.display).toBe('none');
  await click(button('复制地址'));
  expect(setup.getAttribute('aria-expanded')).toBe('true');
  expect(panel(setup).querySelector('code').textContent).toBe(writeText.mock.calls[0][0]);
  expect(query('[role=alert]').textContent).toContain('手动复制');
});

it('keeps the live follow grant visible when switching to a read-only project grant', async () => {
  Object.assign(status, { enabled: true, mode: 'read' });
  Object.assign(status.follow, { enabled: true, active: true, mode: 'repair' });
  editor.readOnly = true;
  await click(button('MCP 插件'));
  await click(button('权限说明'));
  expect(query('.review').textContent).toContain('逐条审阅');
  expect(query('.review').textContent).toContain('共享宏包');
  expect(query('input[name=mcp-mode]')).toBeNull();
  expect(button('重置配置')).toBeUndefined();
  expect(button('撤销自动跟随')).toBeTruthy();
  await click(query('input[value=project]'));
  expect(query('fieldset p').textContent).toContain('自动跟随仍有效');
  expect(query('.review')).toBeNull();
  const confirm = vi.spyOn(useUiStore(pinia), 'confirm').mockResolvedValue(false);
  const revoke = vi.spyOn(api, 'del');
  await click(button('撤销授权'));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('未提交的草稿将丢失'), '撤销此项目的授权？', expect.anything());
  expect(revoke).not.toHaveBeenCalled();
});

it('warns before revoking a newly issued grant and clears visible credentials on mode changes', async () => {
  vi.spyOn(api, 'post').mockImplementationOnce(async () => {
    Object.assign(status.follow, { enabled: true, mode: 'read' });
    return { ...status, config: { mcpServers: { corelatex: { token: 'private-key' } } } };
  });
  await click(button('MCP 插件'));
  await click(button('开启自动跟随'));
  const confirm = vi.spyOn(useUiStore(pinia), 'confirm').mockResolvedValue(false);
  await click(button('撤销自动跟随'));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('连接将断开'), '撤销自动跟随的授权？', expect.anything());
  expect(button('重置配置')).toBeUndefined();
  await click(button('复制 MCP 配置'));
  const field = query('textarea');
  expect(field.value).toContain('private-key');
  await click(query('input[value=repair]'));
  expect(field.value).toBe('');
  expect(button('更新授权')).toBeTruthy();
  expect(query('.effective').textContent).toContain('只读');
  expect(query('[role=alert]')).toBeNull();
  await click(query('input[value=read]'));
  expect(query('textarea')).toBeNull();
  expect(button('复制 MCP 配置')).toBeTruthy();
});

it('keeps rotating an unchanged grant separate from applying new permissions', async () => {
  Object.assign(status.follow, { enabled: true, active: true, mode: 'repair', extended: true, manageProjects: true });
  const confirm = vi.spyOn(useUiStore(pinia), 'confirm').mockResolvedValue(false);
  const post = vi.spyOn(api, 'post');
  await tick();
  await click(button('MCP 插件'));
  expect(query('.main-actions').textContent.trim()).toBe('关闭');
  expect(query('.segments').textContent).not.toContain('完整工具');
  expect(query('.immediate').textContent).toContain('移入回收站');
  expect(query('.immediate').textContent).toContain('直接生效');
  await click(button('重置配置'));
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('旧配置立即失效'), '重置自动跟随的授权？', expect.anything());
  await click(query('input[value=read]'));
  expect(query('.immediate')).toBeNull();
  expect(button('重置配置')).toBeUndefined();
  expect(query('.effective').textContent).toContain('修复 · 完整工具 · 项目管理');
  await click(button('更新授权'));
  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('未提交的草稿将丢失'), '更新自动跟随的授权？', expect.anything());
  expect(post).not.toHaveBeenCalled();
  await click(query('input[value=repair]'));
  expect(button('更新授权')).toBeUndefined();
  expect(query('.effective')).toBeNull();
});

it('does not apply a late confirmation to another scope', async () => {
  Object.assign(status.follow, { enabled: true, mode: 'read' });
  const pending = Promise.withResolvers();
  vi.spyOn(useUiStore(pinia), 'confirm').mockReturnValue(pending.promise);
  const post = vi.spyOn(api, 'post');
  await tick();
  await click(button('MCP 插件'));
  await click(button('重置配置'));
  await click(query('input[value=project]'));
  pending.resolve(true);
  await tick();
  expect(post).not.toHaveBeenCalled();
  expect(button('授权并生成配置')).toBeTruthy();
});

it('prioritizes questions and keeps expanded answers stable through polling, retries and view switches', async () => {
  const post = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('暂时无法提交'));
  const ongoing = { ...task, taskId: 'other', goal: '查看草稿' };
  await openTasks([ongoing, { ...task, prompt }]);
  expect(query('.mcp-task').textContent).toContain(task.goal);
  expect(query('.mcp-task').textContent).toContain('已暂存 2 个文件');
  await click(button('展开问题'));
  const input = query('.mcp-task textarea');
  input.value = ' 个人选项 ';
  input.dispatchEvent(new Event('input'));
  status.activities = JSON.parse(JSON.stringify(status.activities));
  await vi.advanceTimersByTimeAsync(5000);
  expect(query('.question-toggle').getAttribute('aria-expanded')).toBe('true');
  expect(input.value).toBe(' 个人选项 ');
  const enter = options => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...options }));
  expect(enter({ shiftKey: true })).toBe(true);
  expect(enter({ isComposing: true })).toBe(true);
  expect(enter({ keyCode: 229 })).toBe(true);
  expect(enter({ repeat: true })).toBe(false);
  expect(post).not.toHaveBeenCalled();
  expect(enter()).toBe(false);
  await tick();
  expect(post).toHaveBeenCalledWith('/api/projects/abc/desktop-mcp/answer',
    { taskId: task.taskId, questionId: prompt.questionId, answer: '个人选项' }, expect.anything());
  expect(query('[role=alert]').textContent).toContain('暂时无法提交');
  expect(input.value).toBe(' 个人选项 ');
  await click(button('授权与接入'));
  expect(query('.mcp-task')).toBeNull();
  expect(button('重置配置')).toBeTruthy();
  await click(button('任务 · 待回答'));
  expect(query('.mcp-task textarea').value).toBe(' 个人选项 ');
  expect(JSON.stringify([pinia.state.value, sessionStorage, localStorage])).not.toContain('个人选项');

  const delayed = Promise.withResolvers();
  post.mockResolvedValueOnce({ ok: true });
  api.get.mockReturnValueOnce(delayed.promise);
  await click(button('回答'));
  expect(button('APA').disabled).toBe(true);
  status.activities = [{ ...task, prompt: { ...prompt, questionId: 'second', question: '另一个问题' } }];
  delayed.resolve(status);
  await tick();
  expect(post).toHaveBeenCalledTimes(2);
  expect(query('.mcp-task textarea').value).toBe('');
  expect(query('.question-toggle').getAttribute('aria-expanded')).toBe('false');
  expect(query('[role=alert]')).toBeNull();
  expect(useUiStore(pinia).toast).toHaveBeenCalledWith('已回答 MCP 提问');
});

it('confirms stopping just one task and keeps old clients, stale snapshots and read-only projects safe', async () => {
  const post = vi.spyOn(api, 'post');
  const old = { taskId: 'legacy', scope: 'project', summary: '校对正文' };
  await openTasks([old, { ...task, prompt }]);
  expect(document.querySelectorAll('.task-meta .el-button')).toHaveLength(1);
  await click(button('停止任务'));
  expect(query('[role=alert]').textContent).toContain('未提交的草稿');
  await click(button('继续任务'));
  expect(post).not.toHaveBeenCalled();
  editor.readOnly = true;
  await tick();
  expect(button('停止任务').disabled).toBe(true);
  expect(button('APA').disabled).toBe(true);
  editor.readOnly = false;
  api.get.mockRejectedValueOnce(new Error('连接中断'));
  await vi.advanceTimersByTimeAsync(2500);
  expect(button('停止任务').disabled).toBe(true);
  expect(query('.mcp-trigger').textContent).toContain('连接异常');
  await click(button('重试'));
  await click(button('停止任务'));
  post.mockImplementationOnce(async () => {
    status.activities = [old];
    status.recentTasks = [{ ...task, state: 'cancelled', endedAt: Date.now() }];
    return { ok: true };
  });
  await click(button('确认停止'));
  expect(post).toHaveBeenCalledOnce();
  expect(post).toHaveBeenCalledWith('/api/projects/abc/desktop-mcp/cancel', { taskId: 'one' }, expect.anything());
  expect(query('.mcp-result').textContent).toContain('已停止');
  expect(useUiStore(pinia).toast).toHaveBeenCalledWith('已停止 MCP 任务');
  expect(query('.mcp-task').textContent).toContain(old.summary);
  expect(button('停止任务')).toBeUndefined();
  expect(query('.mcp-trigger').textContent).toContain(old.summary);
});

it('reuses the tool timeline and navigates only to files present in the local project tree', async () => {
  const tool = { name: 'edit_file', title: '修改文件', status: 'running', path: 'new.tex', summary: '准备更新' };
  editor.tree = [{ path: 'chapters', type: 'dir', children: [{ path: 'chapters/a.tex', type: 'file' }] }];
  await openTasks([{ ...task, tool }]);
  expect(query('.mcp-trigger').textContent).toContain('修改文件');
  expect(query('.tl-row-status').textContent).toBe('进行中');
  await click(query('.tl-row'));
  expect(query('.tool-result').textContent).toContain('new.tex');
  expect(query('.tool-file-link')).toBeNull();
  status.activities = [{ ...task, tool: { ...tool, path: 'chapters/a.tex', status: 'succeeded' } }];
  await vi.advanceTimersByTimeAsync(2500);
  await click(query('.tl-row'));
  await click(query('.tool-file-link'));
  expect(editor.activeFile).toBe('chapters/a.tex');
  expect(query('.mcp-trigger').getAttribute('aria-expanded')).toBe('false');
});

it('shows summaries as text and only routes pending files from the matching manual proposal', async () => {
  const post = vi.spyOn(api, 'post');
  const summary = '待审阅 <img src="https://example.invalid/a.png"> ![x](https://example.invalid/b.png)';
  await openTasks([], [{ ...task, state: 'review_ready', summary, proposalId: 5, endedAt: Date.now() }]);
  const proposal = { status: 'pending', externalAgent: 'CoreLatex MCP', manualOnly: true };
  editor.pendingChangesets = [
    { ...proposal, id: 4, files: [{ filePath: 'other.tex', status: 'pending' }] },
    { ...proposal, id: 5, files: [{ filePath: 'old.tex', status: 'accepted' }, { filePath: 'this.tex', status: 'pending' }] },
  ];
  await tick();
  expect(query('.mcp-result').open).toBe(true);
  expect(query('.mcp-result img')).toBeNull();
  expect(query('.tl-answer').textContent).toBe(summary);
  await click(button('复制'));
  expect(writeText).toHaveBeenCalledWith(summary);
  expect(query('.tl-answer-actions').textContent).toContain('复制失败');
  writeText.mockResolvedValueOnce();
  await click(button('复制'));
  expect(button('已复制')).toBeTruthy();
  expect(document.querySelectorAll('.review-link')).toHaveLength(1);
  await click(button('审阅 this.tex'));
  expect(editor.proposalReviewRequest).toMatchObject({ filePath: 'this.tex' });
  expect(post).not.toHaveBeenCalled();
});

it('routes only this round’s still-pending files across existing and newly added proposals', async () => {
  await openTasks([], [{ ...task, state: 'review_ready', proposalId: 5, endedAt: Date.now(), proposalFiles: [
    { id: 5, path: 'main.tex' }, { id: 6, path: 'figure.pdf' }, { id: 5, path: 'done.tex' }, { id: 4, path: 'other.tex' },
  ] }]);
  const pending = filePath => ({ filePath, status: 'pending' });
  const proposal = { status: 'pending', externalAgent: 'CoreLatex MCP', manualOnly: true };
  editor.pendingChangesets = [
    { id: 5, manualOnly: true, status: 'pending', files: [pending('main.tex'), pending('unchanged.tex'), { filePath: 'done.tex', status: 'accepted' }] },
    { ...proposal, id: 6, files: [pending('figure.pdf'), pending('other.tex')] },
  ];
  await tick();
  expect([...document.querySelectorAll('.review-link')].map(el => el.textContent.trim())).toEqual(['审阅 main.tex', '审阅 figure.pdf']);
  await click(button('审阅 figure.pdf'));
  expect(editor.proposalReviewRequest).toMatchObject({ filePath: 'figure.pdf' });
});

it('signals a new terminal state until its result is opened and never repeats it on later polls', async () => {
  await openTasks([task]);
  await click(button('关闭'));
  status.activities = [];
  status.recentTasks = [{ ...task, state: 'completed', summary: '检查完毕', endedAt: Date.now() }];
  await vi.advanceTimersByTimeAsync(5000);
  await click(button('MCP · 已完成'));
  expect(query('.mcp-result').textContent).toContain('检查完毕');
  await click(button('关闭'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(button('MCP 插件')).toBeTruthy();
});
