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
  const env = { ...process.env, CORELATEX_MCP_AUTOSTART: '0' };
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
  process.env.CORELATEX_DOWNLOADS_DIR = path.join(data, 'Downloads');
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
    const tabs = desktopMcpWorkspace(() => time);
    assert.equal(tabs.snapshot().ready, false);
    const snapshot = { activeProjectId: 'alpha', openProjectIds: ['alpha', 'beta'], sequence: 5 };
    tabs.update(snapshot);
    assert.equal(tabs.snapshot().active, 'alpha');
    time += 95_000;
    tabs.update(snapshot);
    assert.deepEqual(tabs.snapshot(), { ready: false, active: null, open: new Set() });
    tabs.update({ ...snapshot, sequence: 6, activeProjectId: 'beta' });
    assert.equal(tabs.snapshot().active, 'beta');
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
    const visible = await call('list_projects');
    assert.equal(visible.manageProjects, false);
    assert.deepEqual(visible.projects.map(p => p.projectId).sort(), ['alpha', 'beta']);
    assert.ok(visible.projects.every(p => p.open && !p.active));
    await call('open_project', { projectId: 'alpha' }, /PROJECT_MANAGEMENT_REQUIRED/);
    await call('export_project', { projectId: 'alpha' }, /PROJECT_MANAGEMENT_REQUIRED/);
    await call('connect_task', { ...read, projectId: 'duplicate' }, /PROJECT_NOT_OPEN/);
    const named = await call('connect_task', { ...read, projectName: a.name });
    assert.equal(named.project.publicId, 'alpha');
    assert.ok(named.permissions.tools.includes('list_projects'));
    assert.ok(!named.permissions.tools.includes('close_project'));
    await call('finish_task', summary);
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
    assert.deepEqual(submitted.recentTasks[0].proposalFiles, [{ id: review.proposal.id, path: main.path }]);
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

  async function subscribe(t) {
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
    return { entry, events, request };
  }

  await t.test('project tools work from the home page without a manuscript task and verify the actual tab', async t => {
    const chapter = createProject('chapter', '2-2 审稿意见');
    const removed = createProject('removed', '2-2 deleted');
    db.prepare('UPDATE projects SET deleted=1 WHERE id=?').run(removed.id);
    await api(follow, 'POST', { mode: 'read', manageProjects: 1 }, 400);
    const grant = await api(follow, 'POST', { mode: 'read', manageProjects: true });
    assert.ok(grant.follow.manageProjects);
    assert.ok(!grant.follow.extended);
    const single = (await api(route('alpha'), 'POST', { mode: 'read', manageProjects: true })).config.mcpServers.corelatex;
    await close();
    await start();
    const restored = await status();
    assert.ok(restored.manageProjects && restored.follow.manageProjects);
    const fixed = await client(t, single);
    assert.deepEqual((await fixed('list_projects')).projects.map(p => p.projectId), ['alpha']);
    await fixed('open_project', { projectId: 'chapter' }, /PROJECT_SCOPE/);
    await fixed('export_project', { projectName: chapter.name }, /PROJECT_SCOPE/);
    const plugin = await client(t, installed);
    assert.ok((await focus(1, null, [])).manageProjects);
    const search = await plugin('list_projects', { query: '2-2' });
    await plugin('create_project', { name: '不能创建' }, /READ_ONLY/);
    await plugin('delete_project', { projectId: 'alpha' }, /READ_ONLY/);
    assert.equal(search.total, 1);
    assert.equal(search.nextOffset, null);
    assert.equal(search.projects[0].projectId, 'chapter');
    assert.ok(search.workspaceReady && !search.projects[0].open && !search.projects[0].active);
    assert.equal((await plugin('list_projects', { query: b.name })).total, 0);
    const first = await plugin('list_projects', { query: a.name, limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.nextOffset, 1);
    const next = await plugin('list_projects', { query: a.name, offset: first.nextOffset });
    assert.equal(next.nextOffset, null);
    assert.notEqual(first.projects[0].projectId, next.projects[0].projectId);
    await plugin('open_project', { projectName: a.name }, /AMBIGUOUS_PROJECT/);
    await plugin('open_project', { projectId: 'removed' }, /PROJECT_NOT_FOUND/);
    await plugin('close_project', {}, /PROJECT_REQUIRED/);
    await plugin('connect_task', read, /NO_ACTIVE_PROJECT/);
    await plugin('open_project', { projectId: 'chapter' }, /WORKSPACE_UNAVAILABLE/);
    // During cold start the first tab request can precede the WebView's subscription.
    const earlyOpen = plugin('open_project', { projectId: 'chapter' }, /WORKSPACE_CHANGED/);
    await new Promise(resolve => setTimeout(resolve, 30));
    const { entry, request } = await subscribe(t);
    const reply = (req, fields = {}) => api(entry + 'response', 'POST', {
      requestId: req.requestId, projectId: req.projectId, ok: true, ...fields,
    });
    const tab = async (operation, action, id, heartbeat) => {
      const req = await Promise.race([request(), operation.then(() => assert.fail('Missing desktop request'))]);
      assert.equal(req.projectId, id);
      assert.equal(req.action, action);
      assert.ok(req.expiresAt > Date.now());
      assert.equal((await reply(req, { projectId: 'wrong' })).ok, false);
      if (heartbeat) await focus(...heartbeat);
      assert.ok((await reply(req)).ok);
      assert.equal((await reply(req)).ok, false);
      return operation;
    };
    // An unconfirmed window response can never be used to start a task.
    await tab(earlyOpen, 'open', 'chapter');
    const active = await tab(plugin('connect_task', { ...read, projectName: chapter.name }),
      'open', 'chapter', [2, 'chapter', ['chapter']]);
    assert.equal(active.project.publicId, 'chapter');
    assert.ok(active.permissions.manageProjects && active.permissions.tools.includes('download_pdf'));
    await plugin('close_project', { projectId: 'chapter' }, /PROJECT_BUSY/);
    await plugin('download_pdf', { source: 'preview' }, /COMPILE_REQUIRED/);
    const opened = await tab(plugin('open_project', { projectId: 'alpha' }), 'open', 'alpha', [3, 'alpha', ['chapter', 'alpha']]);
    assert.ok(opened.active && opened.changed);
    assert.equal((await fixed('open_project')).changed, false);
    assert.equal((await plugin('get_task_context')).project.publicId, 'chapter');
    await plugin('download_pdf', { projectId: 'alpha', source: 'preview' }, /TASK_PROJECT_MISMATCH/);
    await plugin('export_project', { includeWorkspace: true }, /EXTENDED_REQUIRED/);
    const zip = await plugin('export_project');
    assert.equal(zip.projectId, 'chapter');
    assert.equal(path.dirname(zip.path), process.env.CORELATEX_DOWNLOADS_DIR);
    assert.equal(zip.bytes, fs.statSync(zip.path).size);
    const { Open } = await import('unzipper');
    const archive = await Open.file(zip.path);
    assert.equal((await archive.files.find(f => f.path === main.path).buffer()).toString(), chapter.source);
    await plugin('download_pdf', {}, /COMPILE_REQUIRED/);
    if (realTex) {
      assert.equal((await plugin('compile_and_preview')).status, 'succeeded');
      const pdf = await plugin('download_pdf', { source: 'preview' });
      assert.equal(pdf.source, 'preview');
      assert.equal(pdf.projectId, 'chapter');
      assert.equal(fs.readFileSync(pdf.path).subarray(0, 5).toString(), '%PDF-');
      // A review-only change leaves all official files and timestamps intact.
      // The old preview must still fail verification in the real MCP pipe.
      const { openAgentDraft } = await import('../src/services/agent/draftPersistence.js');
      const project = db.prepare('SELECT * FROM projects WHERE id=?').get(chapter.id);
      const { lastInsertRowid: chatId } = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project.id, session.user.id);
      const ctx = { db, user: session.user, project, projectDir: projectDir(project.id), chatId,
        agentConfig: { confirmBeforeApply: true }, changesetBuffer: [] };
      const draft = openAgentDraft(ctx);
      const after = chapter.source.replace('Paper chapter', 'Updated paper');
      ctx.changesetBuffer.push({ path: main.path, before: chapter.source, after });
      draft.checkpoint();
      draft.publish();
      const files = fs.readdirSync(path.dirname(pdf.path));
      await plugin('download_pdf', { source: 'preview' }, /COMPILE_STALE/);
      assert.deepEqual(fs.readdirSync(path.dirname(pdf.path)), files);
      assert.equal((await plugin('read_file', main)).content, after);
      assert.equal((await plugin('compile_and_preview')).status, 'succeeded');
      fs.appendFileSync(chapter.file, '\n% edit after compile');
      await plugin('download_pdf', { source: 'preview' }, /COMPILE_STALE/);
      await plugin('download_pdf', {}, /COMPILE_REQUIRED/);
    }
    await plugin('finish_task', summary);
    const busy = plugin('close_project', { projectId: 'chapter' }, /PROJECT_BUSY/);
    await reply(await request(), { ok: false, code: 'PROJECT_BUSY' });
    await busy;
    const closed = await tab(plugin('close_project', { projectId: 'chapter' }), 'close', 'chapter', [4, 'alpha', ['alpha']]);
    assert.ok(closed.changed && !closed.open);
    assert.equal((await plugin('close_project', { projectId: 'chapter' })).changed, false);
    assert.ok(fs.existsSync(chapter.file));
    await tab(fixed('close_project'), 'close', 'alpha', [5, null, []]);
    assert.equal((await plugin('list_projects')).projects.filter(p => p.open).length, 0);
    await tab(plugin('open_project', { projectId: 'duplicate' }), 'open', 'duplicate', [6, 'duplicate', ['duplicate']]);
    assert.equal((await plugin('connect_task', { ...read, projectId: 'duplicate' })).project.publicId, 'duplicate');
    await plugin('finish_task', summary);
    await api(route('alpha'), 'DELETE');
    await api(follow, 'DELETE');
    assert.equal((await focus(7, null, [])).manageProjects, false);
    await plugin('list_projects', {}, /CONNECTION_LOST|PROFILE_UNAVAILABLE|CONNECTION_FAILED/);
  });

  await t.test('project mutations share desktop lifecycle, protect live work and never permanently erase files', async t => {
    const { entry, request } = await subscribe(t);
    const pair = async url => (await api(url, 'POST', { mode: 'repair', manageProjects: true })).config.mcpServers.corelatex;
    const app = await client(t, await pair(follow));
    await focus(8, null, []);
    await app('delete_project', { projectName: a.name }, /AMBIGUOUS_PROJECT/);
    const added = await app('create_project', { name: '  新建草稿  ' });
    const target = { projectId: added.projectId };
    assert.equal(added.name, '新建草稿');
    assert.equal(added.compileEngine, 'xelatex');
    assert.ok(!added.open && !added.archived && !added.deleted);
    const id = db.prepare('SELECT id FROM projects WHERE public_id=?').get(added.projectId).id;
    const source = path.join(projectDir(id), 'main.tex');
    const original = fs.readFileSync(source, 'utf8');
    assert.match(original, /ctexart/);
    const notify = async expected => {
      const event = await request();
      assert.deepEqual(event, { action: 'projects_changed', ...target, name: expected.name,
        archived: expected.archived, deleted: expected.deleted });
    };
    await notify(added);
    const fixed = await client(t, await pair(route(added.projectId)));
    await fixed('create_project', { name: '不允许创建' }, /PROJECT_SCOPE/);
    await fixed('delete_project', { projectId: 'alpha' }, /PROJECT_SCOPE/);
    const result = await fixed('rename_project', { ...target, newName: '  已改名  ' });
    await notify(result);
    assert.equal(result.name, '已改名');
    assert.equal((await app('get_project', { projectName: result.name })).projectId, target.projectId);
    await focus(9, target.projectId, [target.projectId]);
    const context = await app('connect_task', read);
    assert.ok(!context.permissions.tools.includes('archive_project'));
    await app('archive_project', target, /READ_ONLY/);
    await fixed('archive_project', target, /PROJECT_BUSY/);
    await app('finish_task', summary);
    const refused = app('delete_project', target, /PROJECT_BUSY/);
    const first = await request();
    assert.equal(first.action, 'close');
    await api(entry + 'response', 'POST', { ...target, requestId: first.requestId, ok: false, code: 'PROJECT_BUSY' });
    await refused;
    assert.equal((await fixed('get_project')).deleted, false);
    const archive = app('archive_project', target);
    const close = await request();
    assert.equal(close.projectId, target.projectId);
    assert.equal(close.action, 'close');
    await fixed('connect_task', read, /PROJECT_BUSY/);
    await focus(10, null, []);
    await api(entry + 'response', 'POST', { ...target, requestId: close.requestId, ok: true });
    const archived = await archive;
    await notify(archived);
    assert.ok(archived.archived && !archived.open);
    assert.equal((await fixed('list_projects')).total, 0);
    assert.equal((await fixed('list_projects', { view: 'archived' })).projects[0].name, result.name);
    assert.ok((await fixed('get_project')).archived);
    assert.equal((await fixed('export_project')).source, 'project');
    await app('open_project', target, /PROJECT_NOT_FOUND/);
    await app('connect_task', { ...repair, ...target }, /PROJECT_NOT_FOUND/);
    const trashed = await fixed('delete_project', target);
    assert.ok(trashed.archived && trashed.deleted);
    await notify(trashed);
    assert.equal((await fixed('list_projects', { view: 'trash' })).total, 1);
    await fixed('export_project', {}, /PROJECT_STATE/);
    await fixed('delete_project', target, /PROJECT_STATE/);
    const restored = await app('restore_project', target);
    assert.ok(!restored.deleted && restored.archived);
    await notify(restored);
    const active = await fixed('unarchive_project', target);
    await notify(active);
    assert.ok(!active.archived && !active.deleted);
    assert.equal((await fixed('list_projects', { view: 'all' })).total, 1);
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    await api(route(target.projectId), 'DELETE');
    await api(follow, 'DELETE');
  });

  await t.test('live desktop selection crosses authenticated SSE and stdio only for the active locked project', async t => {
    const project = createProject('live', 'Editor');
    const { entry, events, request } = await subscribe(t);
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
