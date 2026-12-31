import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const realTex = ['CoreLatex.Isolate.exe', 'tex/bin/windows/pdflatex.exe'].every(p => fs.existsSync(path.join(runtime, p)));
const read = { intent: 'read', goal: '检查当前文稿' };
const repair = { intent: 'repair', goal: '修改标题' };
const summary = { summary: '已检查' };
const main = { path: 'main.tex' };

// Exercise the distributed stdio plugin, including its schema and named-pipe handshake.
async function client(t, config) {
  const env = { ...process.env };
  delete env.CORELATEX_MCP_TOKEN;
  delete env.CORELATEX_MCP_PROFILE;
  const child = spawn(config.command, config.args, {
    windowsHide: true, env: { ...env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => { child.stdin.end(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let id = 0;
  async function request(method, params) {
    send({ id: ++id, method, params });
    const { value } = await lines.next();
    assert.ok(value, 'MCP plugin exited');
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert.ifError(reply.error);
    return reply.result;
  }
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  send({ method: 'notifications/initialized' });
  const { tools } = await request('tools/list', {});
  const schema = tools.find(tool => tool.name === 'connect_task').inputSchema;
  assert.equal(schema.properties.projectName.type, 'string');
  assert.ok(!schema.required.includes('projectName'));
  return async (name, args = {}, error) => {
    const reply = await request('tools/call', { name, arguments: args });
    const result = JSON.parse(reply.content[0].text);
    assert.equal(!!reply.isError, !!error, name + ' ' + JSON.stringify(result).slice(0, 400));
    if (error) assert.match(result.code, error, result.message);
    return result;
  };
}

test('desktop MCP follows the workspace only when starting a task', {
  skip: process.platform !== 'win32', timeout: 180_000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex MCP 跟随 '));
  const profile = path.join(data, 'profile', 'active.json');
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  process.env.CORELATEX_DATA_DIR = data;
  process.env.CORELATEX_MCP_PROFILE_DIR = path.dirname(profile);
  const { desktopSession } = await import('../src/desktop.js');
  const { startServer } = await import('../src/index.js');
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  let session, server;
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
  function createProject(publicId, name) {
    const id = db.prepare("INSERT INTO projects(name,owner_id,public_id,tex_version) VALUES (?,?,?,'system')")
      .run(name, session.user.id, publicId).lastInsertRowid;
    const source = ['\\documentclass{article}', '\\begin{document}', 'Paper ' + publicId, '\\end{document}'].join('\n');
    const file = path.join(projectDir(id), main.path);
    fs.mkdirSync(projectDir(id), { recursive: true });
    fs.writeFileSync(file, source);
    return { id, name, source, file };
  }
  const a = createProject('alpha', '论文 A');
  const b = createProject('beta', '论文 B');
  createProject('duplicate', a.name);
  await t.test('a stale or duplicated heartbeat cannot revive a previous project', async () => {
    const { desktopMcpWorkspace } = await import('../src/services/desktopMcpWorkspace.js');
    let time = 100;
    const tabs = desktopMcpWorkspace(db, session.user, () => time);
    const snapshot = { activeProjectId: 'alpha', openProjectIds: ['alpha', 'beta'], sequence: 5 };
    tabs.update(snapshot);
    assert.equal(tabs.target(), 'alpha');
    time += 95_000;
    tabs.update(snapshot);
    assert.throws(() => tabs.target(), { code: 'NO_ACTIVE_PROJECT' });
    assert.throws(() => tabs.target(b.name), { code: 'NO_ACTIVE_PROJECT' });
    tabs.update({ ...snapshot, sequence: 6, activeProjectId: 'beta' });
    assert.equal(tabs.target(), 'beta');
  });
  const route = id => '/api/projects/' + id + '/desktop-mcp';
  const workspace = '/api/desktop/mcp/workspace';
  async function api(url, method = 'GET', body, expected = 200, key = session.key) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + url, {
      method, headers: { 'X-CoreLatex-Window': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, method + ' ' + url);
    if (response.ok) return response.json();
  }
  const focus = (sequence, activeProjectId, openProjectIds = ['alpha', 'beta']) =>
    api(workspace, 'POST', { sequence, activeProjectId, openProjectIds });
  const status = (id = 'alpha') => api(route(id));
  const follow = route('alpha') + '?scope=follow';
  const pair = async (url, mode) => (await api(url, 'POST', { mode })).config.mcpServers.corelatex;
  await api(workspace, 'POST', { activeProjectId: 'alpha', openProjectIds: ['alpha'], sequence: 100 }, 403, 'invalid');
  await api(workspace, 'POST', { activeProjectId: 'alpha', openProjectIds: ['beta'], sequence: 100 }, 400);
  assert.equal((await status()).follow.enabled, false);
  const fixedConfig = await pair(route('alpha'), 'read');
  const config = await pair(follow, 'repair');
  const installed = { ...config, env: { CORELATEX_MCP_PROFILE: 'active' } };
  const saved = JSON.parse(fs.readFileSync(profile, 'utf8'));
  assert.equal(saved.version, 1);
  assert.ok(saved.token && saved.token === config.env.CORELATEX_MCP_TOKEN);
  const call = await client(t, config);

  await t.test('ignore stale focus, pin a draft across tab closure, unlock on discard or finish', async () => {
    await call('connect_task', read, /NO_ACTIVE_PROJECT/);
    await focus(2, 'alpha');
    await focus(1, 'beta');
    assert.equal((await call('connect_task', repair)).project.name, a.name);
    const { version } = await call('read_file', main);
    await call('edit_draft', { ...main, version, search: 'Paper alpha', replace: 'Revised' });
    await focus(3, 'beta', ['beta']);
    await call('connect_task', { ...read, projectName: b.name }, /TASK_ACTIVE/);
    assert.equal((await call('get_task_context')).project.name, a.name);
    assert.equal((await call('read_file', main)).content, a.source.replace('Paper alpha', 'Revised'));
    await call('finish_task', summary, /COMPILE_REQUIRED/);
    const { follow } = await status('beta');
    assert.ok(follow.active);
    assert.deepEqual(follow.lockedProjects, [a.name]);
    assert.equal((await call('discard_task')).state, 'discarded');
    assert.equal(fs.readFileSync(a.file, 'utf8'), a.source);
    assert.equal((await call('connect_task', read)).project.name, b.name);
    await focus(4, null);
    assert.equal((await call('read_file', main)).content, b.source);
    assert.equal((await call('finish_task', summary)).state, 'completed');
    assert.deepEqual((await status()).follow.lockedProjects, []);
    await call('connect_task', read, /NO_ACTIVE_PROJECT/);
    await call('connect_task', { ...read, projectName: a.name }, /NO_ACTIVE_PROJECT/);
  });

  await t.test('an installed client can select only a unique exact name among open projects', async t => {
    const plugin = await client(t, installed);
    const named = { ...read, projectName: a.name };
    await focus(5, 'beta', ['beta']);
    await plugin('connect_task', named, /PROJECT_NOT_OPEN/);
    await focus(6, 'beta', ['alpha', 'beta', 'duplicate']);
    await plugin('connect_task', named, /AMBIGUOUS_PROJECT/);
    await focus(7, 'beta');
    await plugin('connect_task', { ...read, projectName: '论文' }, /PROJECT_NOT_OPEN/);
    await plugin('connect_task', { ...read, projectName: '论文 a' }, /PROJECT_NOT_OPEN/);
    assert.equal((await plugin('connect_task', named)).project.name, a.name);
    assert.equal((await call('connect_task', read)).project.name, b.name);
    assert.deepEqual((await status()).follow.lockedProjects.sort(), [a.name, b.name]);
    assert.equal((await plugin('read_file', main)).content, a.source);
    await plugin('finish_task', summary);
    assert.deepEqual((await status()).follow.lockedProjects, [b.name]);
    await call('discard_task');
  });

  await t.test('a native review and its revision belong only to the project locked before switching', {
    skip: !realTex,
  }, async () => {
    const beforeA = await status(), beforeB = await status('beta');
    await focus(8, 'alpha');
    await call('connect_task', repair);
    const { version } = await call('read_file', main);
    await call('edit_draft', { ...main, version, search: 'Paper alpha', replace: 'Revised' });
    await focus(9, 'beta');
    const compile = await call('compile_and_preview');
    assert.equal(compile.status, 'succeeded', JSON.stringify(compile).slice(0, 600));
    const review = await call('finish_task', summary);
    assert.equal(review.state, 'review_ready');
    assert.equal(db.prepare('SELECT project_id FROM changesets WHERE id=?').get(review.proposal.id).project_id, a.id);
    const submitted = await status();
    assert.equal(submitted.revision, beforeA.revision + 1);
    assert.equal(submitted.recentTasks[0].proposalId, review.proposal.id);
    assert.equal(submitted.recentTasks[0].taskId, review.taskId);
    assert.equal(submitted.recentTasks[0].state, 'review_ready');
    await api(route('alpha') + '/cancel', 'POST', { taskId: review.taskId }, 409);
    assert.equal((await call('task_status')).proposal.status, 'pending');
    assert.equal((await status('beta')).revision, beforeB.revision);
    assert.equal(fs.readFileSync(a.file, 'utf8'), a.source);
    assert.equal(fs.readFileSync(b.file, 'utf8'), b.source);
    assert.equal((await call('connect_task', read)).project.name, b.name);
    await call('finish_task', summary);
  });

  await t.test('restart restores both grants but requires fresh focus, revoking either scope is independent', async t => {
    await close();
    await start();
    const state = await status();
    assert.equal(state.mode, 'read');
    assert.equal(state.follow.mode, 'repair');
    assert.deepEqual(state.follow.lockedProjects, []);
    assert.ok(!JSON.stringify(state).includes(saved.token));
    const auto = await client(t, config);
    const fixed = await client(t, fixedConfig);
    await auto('connect_task', read, /NO_ACTIVE_PROJECT/);
    await focus(1, 'beta');
    await fixed('connect_task', { ...read, projectName: b.name }, /PROJECT_SCOPE/);
    await fixed('connect_task', repair, /READ_ONLY/);
    assert.equal((await fixed('connect_task', { ...read, projectName: a.name })).project.name, a.name);
    assert.equal((await auto('connect_task', repair)).project.name, b.name);
    await api(follow, 'DELETE');
    assert.equal((await status()).follow.enabled, false);
    assert.ok(!fs.existsSync(profile));
    await auto('read_file', main, /CONNECT_REQUIRED|CONNECTION_LOST/);
    assert.equal((await fixed('read_file', main)).content, a.source);
    const plugin = await client(t, installed);
    await plugin('connect_task', read, /PROFILE_UNAVAILABLE/);
    await pair(follow, 'read');
    await auto('connect_task', read, /CONNECTION_FAILED/);
    await plugin('connect_task', repair, /READ_ONLY/);
    assert.equal((await plugin('connect_task', read)).project.name, b.name);
    await api(route('alpha'), 'DELETE');
    assert.equal((await status()).enabled, false);
    assert.equal((await plugin('read_file', main)).content, b.source);
    await focus(2, 'alpha');
    db.prepare('UPDATE projects SET archived=1 WHERE id=?').run(b.id);
    await plugin('read_file', main, /DESKTOP_403/);
    await plugin('connect_task', read, /TASK_ACTIVE/);
    assert.equal((await plugin('discard_task')).state, 'discarded');
    await plugin('connect_task', { ...read, projectName: b.name }, /PROJECT_NOT_OPEN/);
    assert.equal((await plugin('connect_task', read)).project.name, a.name);
  });

  await t.test('live desktop selection crosses authenticated SSE and stdio only for the active locked project', async t => {
    const project = createProject('live', 'Editor');
    const entry = '/api/desktop/mcp/editor/';
    await api(entry + 'requests', 'GET', undefined, 403, 'invalid');
    const controller = new AbortController();
    t.after(() => controller.abort());
    const stream = await fetch('http://127.0.0.1:' + server.address().port + entry + 'requests', {
      headers: { 'X-CoreLatex-Window': session.key }, signal: controller.signal,
    });
    assert.equal(stream.status, 200);
    const events = createInterface({ input: Readable.fromWeb(stream.body) })[Symbol.asyncIterator]();
    async function request() {
      for (;;) {
        const { value, done } = await events.next();
        assert.ok(!done);
        if (value.startsWith('data: ')) return JSON.parse(value.slice(6));
      }
    }
    const activate = (sequence, activeProjectId) => api(workspace, 'POST', {
      sequence, activeProjectId, openProjectIds: ['alpha', 'live'], activeFiles: { alpha: main.path, live: main.path },
    });
    await activate(20, 'live');
    const config = (await api(follow, 'POST', { mode: 'repair', extended: true })).config.mcpServers.corelatex;
    const plugin = await client(t, config);
    const task = await plugin('connect_task', repair);
    assert.equal(task.currentFile, main.path);
    assert.equal(task.selection, undefined);
    const from = project.source.indexOf('Paper live');
    const start = { line: 3, column: 1 }, end = { line: 3, column: 11 };
    const raw = { activeFile: main.path, cursor: end, unsaved: false, documentLength: project.source.length,
      documentHash: createHash('sha256').update(project.source).digest('hex'), selectionCount: 1,
      selection: { start, end, from, to: from + 10, text: 'Paper live', truncated: false },
      surrounding: { startLine: 2, endLine: 4, text: 'extra', truncated: false },
      visibleRange: { startLine: 1, endLine: 4 }, pdfPage: 7, unrelated: 'private composer' };
    const respond = (req, context = raw, projectId = req.projectId) =>
      api(entry + 'response', 'POST', { projectId, requestId: req.requestId, context });
    const hidden = plugin('get_editor_context', { includeSelection: false });
    const req = await request();
    assert.equal(req.projectId, 'live');
    assert.equal(req.activeFile, main.path);
    assert.equal(req.includeSelection, false);
    assert.equal((await respond(req, raw, 'alpha')).ok, false);
    assert.equal((await respond(req)).ok, true);
    const result = await hidden;
    assert.deepEqual(result.selection, { from, to: from + 10, start, end });
    assert.equal(result.pdfPage, 7);
    assert.equal(result.selectionId, undefined);
    assert.equal(result.surrounding, undefined);
    assert.equal(result.unrelated, undefined);
    assert.equal((await respond(req)).ok, false);
    const pending = plugin('get_editor_context', {}, /EDITOR_UNAVAILABLE/);
    const previous = await request();
    await activate(21, 'alpha');
    await activate(22, 'live');
    await respond(previous);
    await pending;
    const live = plugin('get_editor_context', { contextLines: 1 });
    await respond(await request(), { ...raw, unsaved: true });
    const unsaved = await live;
    assert.ok(unsaved.unsaved);
    assert.equal(unsaved.surrounding.text, 'extra');
    assert.equal(unsaved.selectionId, undefined);
    const read = plugin('get_editor_context');
    await respond(await request());
    const { selectionId, selection } = await read;
    assert.equal(selection.text, 'Paper live');
    assert.ok(selectionId);
    const edit = plugin('edit_selection', { selectionId, replace: 'Paper revised' });
    await respond(await request());
    assert.equal((await edit).applied, false);
    assert.equal((await plugin('inspect_file', main)).staged, true);
    assert.match((await plugin('get_document_context')).content, /Paper revised/);
    assert.equal((await plugin('list_files', { limit: 1 })).files[0].staged, true);
    await activate(23, 'alpha');
    await plugin('get_editor_context', {}, /EDITOR_UNAVAILABLE/);
    assert.equal((await plugin('compile_and_preview')).status, 'succeeded');
    const review = await plugin('finish_task', summary);
    assert.equal(review.state, 'review_ready');
    assert.equal(fs.readFileSync(project.file, 'utf8'), project.source);
    assert.equal(fs.readFileSync(a.file, 'utf8'), a.source);
    // The Windows host may wait for the backend before disposing the WebView.
    // Closing MCP must therefore finish the response even with a live reader.
    server.closeMcp();
    // readLine still has the empty SSE separator after the last data frame.
    for await (const line of events) assert.ok(!line || line.startsWith(':'));
    await api(entry + 'requests', 'GET', undefined, 503);
  });
});
