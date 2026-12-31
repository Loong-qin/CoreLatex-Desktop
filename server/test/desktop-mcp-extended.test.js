import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const read = { intent: 'read', goal: '检查当前文档' };
async function client(t, config) {
  const child = spawn(config.command, config.args, {
    windowsHide: true, env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const disconnect = () => { if (!child.stdin.writableEnded) child.stdin.end(); };
  t.after(disconnect);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let serial = 0;
  async function request(method, params) {
    const id = ++serial;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const { value } = await lines.next();
    assert.ok(value, 'MCP plugin exited');
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert.ifError(reply.error);
    return reply.result;
  }
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const call = async (name, args = {}, expected) => {
    const reply = await request('tools/call', { name, arguments: args });
    const result = JSON.parse(reply.content[0].text);
    assert.equal(!!reply.isError, !!expected, name + ' ' + JSON.stringify(result).slice(0, 300));
    if (expected) assert.equal(result.code, expected, result.message);
    return result;
  };
  return Object.assign(call, { disconnect });
}

test('extended desktop MCP grants, document context and interactive tasks', {
  skip: process.platform !== 'win32', timeout: 60_000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex MCP 完整工具 '));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR ||= fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
  process.env.CORELATEX_DATA_DIR = data;
  process.env.CORELATEX_MCP_PROFILE_DIR = path.join(data, 'profile');
  const { desktopSession } = await import('../src/desktop.js');
  const { startServer } = await import('../src/index.js');
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  let server, session;
  async function start() {
    session = desktopSession();
    server = startServer(0, '127.0.0.1', session);
    await once(server, 'listening');
  }
  async function close() {
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
  t.after(async () => {
    await close();
    resetDb();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 4 });
  });
  await start();
  const db = getDb();
  for (const name of ['alpha', 'beta']) {
    const id = db.prepare('INSERT INTO projects(name,owner_id,public_id) VALUES(?,?,?)')
      .run(name, session.user.id, name).lastInsertRowid;
    fs.mkdirSync(projectDir(id), { recursive: true });
    fs.writeFileSync(path.join(projectDir(id), 'main.tex'), name + ' main');
    fs.writeFileSync(path.join(projectDir(id), 'chapter.tex'), name + ' chapter');
    if (name === 'alpha') fs.writeFileSync(path.join(projectDir(id), 'large.txt'), 'first\n' + 'x'.repeat(8 * 1024 * 1024));
  }
  async function api(route, method = 'GET', body, expected = 200, key = session.key) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
      method, headers: { 'X-CoreLatex-Window': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, method + ' ' + route);
    if (response.ok) return response.json();
  }
  const a = '/api/projects/alpha/desktop-mcp', b = '/api/projects/beta/desktop-mcp';
  const follow = a + '?scope=follow';
  const pair = async (url, options) => (await api(url, 'POST', options)).config.mcpServers.corelatex;
  const workspace = '/api/desktop/mcp/workspace';
  const snapshot = { activeProjectId: 'alpha', openProjectIds: ['alpha', 'beta'],
    activeFiles: { alpha: 'chapter.tex', beta: 'main.tex' }, sequence: 1 };
  async function waitForQuestion() {
    for (let i = 0; i < 100; i++) {
      const item = (await api(a)).activities?.find(task => task.prompt);
      if (item) return item;
      await delay(20);
    }
    assert.fail('No question arrived in the authorized desktop project');
  }
  await t.test('migration preserves old credentials without granting more tools', async t => {
    const fixed = await pair(a, { mode: 'read' });
    const automatic = await pair(follow, { mode: 'repair' });
    await close();
    // Recreate the two pre-upgrade schemas in the disposable test database.
    for (const table of ['desktop_mcp_grants', 'desktop_mcp_follow']) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN extended; ALTER TABLE ${table} DROP COLUMN manage_projects`);
    }
    await start();
    const state = await api(a);
    assert.ok(!('extended' in state) && !('extended' in state.follow));
    assert.ok(!state.manageProjects && !state.follow.manageProjects);
    await api(workspace, 'POST', snapshot);
    for (const config of [fixed, automatic]) {
      const call = await client(t, config);
      const { permissions, taskId } = await call('connect_task', read);
      assert.equal(permissions.extended, false);
      const activity = (await api(a)).activities[0];
      assert.equal(activity.taskId, taskId);
      assert.equal(activity.intent, 'read');
      assert.equal(activity.scope, config === fixed ? 'project' : 'follow');
      assert.equal(activity.goal, read.goal);
      assert.equal(activity.canCancel, true);
      await call('get_document_context', {}, 'EXTENDED_REQUIRED');
      await call('discard_task');
      const ended = (await api(a)).recentTasks[0];
      assert.equal(ended.taskId, taskId);
      assert.equal(ended.state, 'discarded');
    }
    for (const extended of [null, 1, 'true']) await api(a, 'POST', { mode: 'read', extended }, 400);
    assert.ok(!('extended' in await api(a)));
  });

  const fixed = await pair(a, { mode: 'repair', extended: true });
  assert.ok(!('extended' in (await api(a)).follow));
  const automatic = await pair(follow, { mode: 'read', extended: true });
  await close();
  await start();
  await t.test('restores each scope independently, keeps read tasks read-only, and follows only the locked file', async t => {
    const state = await api(a);
    assert.equal(state.extended, true);
    assert.equal(state.follow.extended, true);
    assert.ok(!('extended' in await api(b)));
    await api(workspace, 'POST', snapshot);
    const call = await client(t, automatic);
    const context = await call('connect_task', read);
    assert.equal(context.permissions.extended, true);
    assert.ok(!context.permissions.tools.includes('write_file'));
    assert.equal(context.currentFile, 'chapter.tex');
    await call('write_file', { path: 'new.tex', content: 'test' }, 'READ_ONLY');
    await call('read_file', { path: 'large.txt' }, 'RESPONSE_TOO_LARGE');
    assert.equal((await call('read_file', { path: 'large.txt', offset: 1, limit: 1 })).content, 'first');
    assert.equal((await call('get_document_context')).content, 'alpha chapter');
    await api(workspace, 'POST', { ...snapshot, sequence: 2, activeProjectId: 'beta',
      activeFiles: { alpha: 'main.tex', beta: 'main.tex' } });
    await api(workspace, 'POST', snapshot);
    assert.equal((await call('get_document_context')).content, 'alpha main');
    for (const activeFiles of [{ other: 'other.tex' }, { alpha: '../beta/main.tex' }, { alpha: 'C:/private' }]) {
      await api(workspace, 'POST', { ...snapshot, sequence: 3, activeFiles }, 400);
    }
    await api(workspace, 'POST', { sequence: 3, activeProjectId: 'beta', openProjectIds: ['beta'], activeFiles: { beta: 'main.tex' } });
    assert.deepEqual(await call('get_document_context'), { file: null, content: '' });
    await call('finish_task', { summary: '已检查' });
    const project = await client(t, fixed);
    const info = await project('connect_task', { intent: 'repair', goal: '核对授权' });
    assert.equal(info.permissions.extended, true);
    assert.ok(info.permissions.tools.includes('write_file'));
    await project('discard_task');
  });

  await t.test('isolates progress, answers the current question once, and clears task state on completion', async t => {
    await api(workspace, 'POST', { ...snapshot, sequence: 4 });
    const call = await client(t, automatic);
    const { taskId } = await call('connect_task', read);
    await call('report_progress', { summary: '核对引用' });
    await api(workspace, 'POST', { ...snapshot, activeProjectId: 'beta', sequence: 5 });
    assert.equal((await api(a)).activities[0].summary, '核对引用');
    assert.ok(!(await api(b)).activities);
    const question = { question: '引用格式？', options: ['APA', 'MLA'] };
    const reply = call('ask_user', question);
    const item = await waitForQuestion();
    assert.equal(item.taskId, taskId);
    assert.deepEqual(item.prompt.options, question.options);
    assert.ok(!(await api(b)).activities);
    const body = { taskId, questionId: item.prompt.questionId, answer: 'APA' };
    await api(b + '/answer', 'POST', body, 409);
    await api(a + '/answer', 'POST', body, 403, 'invalid');
    await api(a + '/answer', 'POST', { ...body, answer: ' ' }, 400);
    await api(a + '/answer', 'POST', body);
    assert.deepEqual(await reply, { answer: 'APA' });
    await api(a + '/answer', 'POST', body, 409);
    const next = call('ask_user', { question: '署名？' });
    const second = await waitForQuestion();
    await api(a + '/answer', 'POST', body, 409);
    await api(a + '/answer', 'POST', { taskId, questionId: second.prompt.questionId, answer: '张三' });
    assert.deepEqual(await next, { answer: '张三' });
    const long = call('ask_user', { question: '其他约束？' });
    const third = await waitForQuestion();
    const answer = '保留公式。'.repeat(800);
    await api(a + '/answer', 'POST', { taskId, questionId: third.prompt.questionId, answer });
    assert.deepEqual(await long, { answer });
    const refreshed = await call('get_task_context');
    assert.equal(refreshed.permissions.contextPaging, true);
    assert.equal(refreshed.contextPages.answers.total, 3);
    const page = await call('get_task_context', { cursor: refreshed.contextPages.answers.nextCursor });
    assert.equal(page.answers.at(-1).answer, answer);
    assert.equal(page.nextCursor, null);
    await call('write_file', { path: 'new.tex', content: 'test' }, 'READ_ONLY');
    assert.ok(!JSON.stringify(await api(a)).includes('张三'));
    await call('finish_task', { summary: '已确认' });
    const completed = await api(a);
    assert.ok(!completed.activities);
    const [latest] = completed.recentTasks;
    assert.equal(latest.taskId, taskId);
    assert.equal(latest.state, 'completed');
    assert.equal(latest.summary, '已确认');
    assert.ok(Number.isSafeInteger(latest.endedAt));
    assert.ok(!JSON.stringify(completed).includes('张三'));
    await call('finish_task', { summary: '重复提交' });
    assert.deepEqual((await api(a)).recentTasks, completed.recentTasks);
    await api(a + '/cancel', 'POST', { taskId }, 409);
  });

  await t.test('tool activity exposes labels and outcomes only, and revisions follow immediate writes only', async t => {
    const call = await client(t, fixed);
    const { taskId } = await call('connect_task', { goal: '整理材料 token=keep-private', intent: 'repair' });
    const current = async () => (await api(a)).activities.find(item => item.taskId === taskId);
    const before = await api(a);
    await call('read_file', { path: 'chapter.tex' });
    const { tool } = await current();
    assert.equal(tool.status, 'succeeded');
    assert.equal(tool.path, 'chapter.tex');
    assert.equal(tool.title, '读取文件');
    assert.match(tool.summary, /第 1–1 行/);
    await call('edit_file', { path: 'chapter.tex', search: 'alpha', replace: 'confidential draft' });
    const changed = await current();
    assert.equal(changed.pendingFiles, 1);
    assert.match(changed.tool.summary, /暂存/);
    await call('edit_file', { path: 'chapter.tex', search: 'missing', replace: 'replacement' }, 'EDIT_SEARCH_NOT_FOUND');
    const failed = await current();
    assert.equal(failed.tool.status, 'failed');
    assert.equal(failed.pendingFiles, 1);
    assert.doesNotMatch(JSON.stringify(failed), /keep-private|confidential|replacement|missing/);
    const file = { path: '_workspace/notes.txt', content: 'workspace secret' };
    await call('write_file', file);
    await call('write_file', file);
    await call('save_project_memory', { title: 'Notation', content: 'private memory' });
    const state = await api(a);
    assert.equal(state.revision, before.revision);
    assert.equal(state.workspaceRevision, before.workspaceRevision + 1);
    assert.equal(state.memoryRevision, before.memoryRevision + 1);
    assert.doesNotMatch(JSON.stringify(state), /workspace secret|private memory/);
    const elsewhere = await api(b);
    assert.equal(elsewhere.memoryRevision, 0);
    assert.equal(elsewhere.workspaceRevision, 0);
    assert.ok(!elsewhere.recentTasks && !elsewhere.activities);
    await call('delete_file', { path: file.path });
    await call('discard_task');
    assert.equal((await api(a)).workspaceRevision, before.workspaceRevision + 2);
  });

  await t.test('only the owner can stop one live task, including a waiting question, without revoking the pipe', async t => {
    const first = await client(t, fixed), second = await client(t, fixed);
    const { taskId } = await first('connect_task', { goal: '准备校对', intent: 'repair' });
    const peer = await second('connect_task', read);
    await first('write_file', { path: 'new.tex', content: 'pending' });
    const reply = first('ask_user', { question: '选用哪种格式？' }, 'TASK_CANCELLED');
    const { prompt } = await waitForQuestion();
    await api(a + '/cancel', 'POST', { taskId }, 403, 'invalid');
    await api(b + '/cancel', 'POST', { taskId }, 409);
    assert.equal((await api(a)).activities.length, 2);
    await api(a + '/cancel', 'POST', { taskId });
    await reply;
    const state = await api(a);
    assert.ok(state.active && state.enabled && state.extended);
    assert.deepEqual(state.activities.map(item => item.taskId), [peer.taskId]);
    assert.equal(state.recentTasks[0].state, 'cancelled');
    assert.equal(state.recentTasks[0].taskId, taskId);
    assert.equal((await first('task_status')).state, 'cancelled');
    await first('finish_task', { summary: '继续' }, 'TASK_CANCELLED');
    await api(a + '/answer', 'POST', { taskId, questionId: prompt.questionId, answer: '不要继续' }, 409);
    await api(a + '/cancel', 'POST', { taskId }, 409);
    await first('connect_task', read);
    assert.ok(!(await first('list_files')).files.some(file => file.path === 'new.tex'));
    await first('finish_task', { summary: '已确认' });
    assert.equal((await second('read_file', { path: 'main.tex' })).content, 'alpha main');
    await second('finish_task', { summary: '已确认' });
    assert.equal((await api(a)).recentTasks.length, 5);
  });

  await t.test('a disconnected client drops its question and progress without revoking the grant', async t => {
    const call = await client(t, fixed);
    await call('connect_task', read);
    await call('report_progress', { summary: '正在整理' });
    const reply = call('ask_user', { question: '署名？' });
    await waitForQuestion();
    const closed = assert.rejects(reply, /MCP plugin exited/);
    call.disconnect();
    await closed;
    for (let i = 0; i < 100 && (await api(a)).active; i++) await delay(20);
    const state = await api(a);
    assert.ok(state.extended && !state.active && !state.activities);
    assert.equal(state.recentTasks[0].state, 'disconnected');
    assert.doesNotMatch(JSON.stringify(state.recentTasks), /署名|正在整理/);
  });

  await t.test('revocation cancels a waiting question and a basic reissue cannot reuse extended rights', async t => {
    const call = await client(t, fixed);
    await call('connect_task', read);
    const reply = call('ask_user', { question: '补充信息？' }, 'CONNECTION_LOST');
    const { taskId, prompt } = await waitForQuestion();
    await api(a, 'DELETE');
    await reply;
    const state = await api(a);
    assert.ok(!state.activities && !state.enabled && !('extended' in state));
    assert.ok(!state.recentTasks?.some(item => item.scope === 'project'));
    assert.equal(state.follow.extended, true);
    await api(a + '/answer', 'POST', { taskId, questionId: prompt.questionId, answer: '过期' }, 409);
    const basic = await client(t, await pair(follow, { mode: 'read' }));
    assert.equal((await basic('connect_task', read)).permissions.extended, false);
    await basic('report_progress', { summary: '未授权' }, 'EXTENDED_REQUIRED');
  });
});
