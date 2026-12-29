import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-mcp-tools-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = dir;
process.env.CORELATEX_RUNTIME_DIR ||= fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { desktopSession } = await import('../src/desktop.js');
const { createMcpTaskSession } = await import('../src/services/desktopMcpTasks.js');
const { getToolDefinitions } = await import('../src/services/agent/tools.js');
const { getReviewSnapshot, resolveReviewHunk } = await import('../src/services/agent/changesets.js');
const { tools } = await import('../mcp/corelatex-mcp.mjs');
const { user } = desktopSession();
const db = getDb();
const file = 'main.tex';
const manuscript = ['\\documentclass{article}', '\\begin{document}', 'Alpha', 'Middle', 'Beta', '\\end{document}'].join('\n');
after(() => { resetDb(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });

async function fixture(t, { extended = true, config = {}, intent = 'repair' } = {}) {
  db.prepare('UPDATE settings SET agent_config=? WHERE user_id=?').run(JSON.stringify(config), user.id);
  const id = db.prepare("INSERT INTO projects(name,owner_id,public_id,tex_version) VALUES('Draft',?,lower(hex(randomblob(12))),'system')").run(user.id).lastInsertRowid;
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(id);
  const root = projectDir(id);
  fs.mkdirSync(path.join(root, '_workspace'), { recursive: true });
  fs.writeFileSync(path.join(root, file), manuscript);
  const grant = { user, mode: 'repair', grantId: 'grant' + id, extended, locks: new Map(), current: () => project, select: () => project,
    currentFile: () => file, notify() {}, reportProgress() { return { ok: true }; } };
  const session = createMcpTaskSession(grant, new AbortController().signal);
  t.after(() => session.dispose());
  const call = async (name, args = {}) => (await session.call(name, args)).result;
  const info = await call('connect_task', { intent, goal: 'Verify the selected changes.' });
  return { call, info, root, id, session, grant };
}

test('each desktop tool has a matching schema and is reachable under matching permissions', async t => {
  const { info } = await fixture(t, { config: { collaborationTier: 'full', allowRunScripts: true } });
  for (const { function: fn } of getToolDefinitions()) {
    const plugin = tools.find(tool => tool.name === fn.name);
    assert.ok(plugin, fn.name);
    for (const key of Object.keys(fn.parameters.properties)) assert.ok(plugin.inputSchema.properties[key], fn.name + '.' + key);
  }
  assert.deepEqual(new Set(info.permissions.tools), new Set(tools.map(tool => tool.name)));
  assert.equal(info.permissions.tools.length, 37);
  assert.ok(info.permissions.filePaging);
  assert.deepEqual(info.permissions.assetFormats, ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp']);
  assert.equal(info.permissions.tools.includes('install_font'), false);
  assert.ok(info.rules.some(line => line.includes('pages=all')));
  assert.match(info.rules.join('\n'), /省略 pages 只编译/);
  assert.match(info.rules.join('\n'), /正文默认避免图表独占整页/);
  assert.match(info.rules.join('\n'), /按图号重新定位/);
});

test('the pipe respects older grants, intent and live script/network settings', async t => {
  const basic = await fixture(t, { extended: false });
  for (const name of ['get_editor_context', 'inspect_file', 'edit_selection'])
    await assert.rejects(basic.call(name), { code: 'EXTENDED_REQUIRED' });
  await assert.rejects(basic.call('list_files', { limit: 1 }), { code: 'EXTENDED_REQUIRED' });
  await assert.rejects(basic.call('read_workspace'), { code: 'EXTENDED_REQUIRED' });
  await assert.rejects(basic.call('read_file', { path: file, view: 'project' }), { code: 'EXTENDED_REQUIRED' });
  const { call } = await fixture(t, { config: { allowWebAccess: false, confirmBeforeApply: true, allowRunScripts: true } });
  for (const name of ['web_fetch', 'run_in_workspace', 'run_skill_script', 'run_agent_graph'])
    await assert.rejects(call(name), { code: 'TOOL_DISABLED' });
  await assert.rejects(call('approve'), { code: 'UNKNOWN_TOOL' });
  await assert.rejects(call('write_file', { path: file, content: 'abc', apply: true }), { code: 'INVALID_ARGUMENTS' });
  const read = await fixture(t, { intent: 'read' });
  for (const name of ['write_file', 'save_project_memory', 'install_tex_runtime', 'install_python_packages', 'delete_file', 'copy_to_project', 'edit_selection'])
    await assert.rejects(read.call(name), { code: 'READ_ONLY' });
});

test('only the precise saved selection is editable, including duplicate text and UTF-16 offsets', async t => {
  const { root, call, grant } = await fixture(t);
  const text = '原文🧪\r\n同一句话\r\n同一句话\r\n别处保留';
  const from = text.lastIndexOf('同一句话'), to = from + 4;
  fs.writeFileSync(path.join(root, file), text);
  const snapshot = { activeFile: file, selection: { text: '同一句话', from, to, truncated: false }, selectionCount: 1,
    documentLength: text.length, documentHash: sha(text), unsaved: false };
  const editor = {};
  grant.readEditor = async () => ({ context: snapshot, editor });
  const get = () => call('get_editor_context');
  const replace = selectionId => call('edit_selection', { selectionId, replace: '只改此处' });
  const id = (await get()).selectionId;
  assert.ok(id);
  await assert.rejects(call('write_file', { path: file, content: 'overwrite' }), /读/);
  snapshot.selection.from -= 6;
  snapshot.selection.to -= 6;
  await assert.rejects(replace(id), { code: 'SELECTION_STALE' });
  snapshot.selection.from = from;
  snapshot.selection.to = to;
  await assert.rejects(replace(id), { code: 'SELECTION_STALE' });
  for (const [field, value] of [['unsaved', true], ['selectionCount', 2], ['documentHash', sha('different')]]) {
    const original = snapshot[field];
    snapshot[field] = value;
    assert.equal((await get()).selectionId, undefined);
    snapshot[field] = original;
  }
  snapshot.selection.truncated = true;
  assert.equal((await get()).selectionId, undefined);
  snapshot.selection.truncated = false;
  const stale = await get();
  fs.writeFileSync(path.join(root, file), text.replace('保留', '更改'));
  await assert.rejects(replace(stale.selectionId), { code: 'SELECTION_STALE' });
  fs.writeFileSync(path.join(root, file), text);
  const current = await get();
  const result = await replace(current.selectionId);
  assert.ok(result.staged && !result.applied);
  assert.equal((await get()).selectionId, undefined);
  assert.equal((await call('get_document_context')).content, text.slice(0, from) + '只改此处' + text.slice(to));
  assert.equal((await call('read_file', { path: file, view: 'project' })).content, text);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), text);
});

test('a context change while asking the author preserves the answer on refresh', async t => {
  const { call, grant } = await fixture(t);
  grant.askUser = async () => {
    db.prepare('UPDATE settings SET agent_config=? WHERE user_id=?').run(JSON.stringify({ allowWebAccess: false }), user.id);
    return { answer: '第二幅' };
  };
  await assert.rejects(call('ask_user', { question: '修改哪幅图？' }), { code: 'CONTEXT_REQUIRED' });
  assert.deepEqual((await call('get_task_context')).answers, [{ question: '修改哪幅图？', answer: '第二幅' }]);
});

test('file metadata and paging work for read tasks without silently granting edit coverage', async t => {
  const { call, root, info } = await fixture(t, { intent: 'read' });
  assert.ok(info.permissions.tools.includes('inspect_file'));
  assert.ok(info.permissions.tools.includes('get_editor_context'));
  assert.ok(!info.permissions.tools.includes('edit_selection'));
  assert.equal(info.permissions.assetFormats, undefined);
  fs.writeFileSync(path.join(root, 'data.dat'), 'α=β\n2');
  assert.equal((await call('read_file', { path: 'data.dat' })).content, 'α=β\n2');
  const { files, nextOffset } = await call('list_files', { directory: '', limit: 1 });
  assert.equal(files.length, 1);
  assert.equal(nextOffset, 1);
  assert.equal((await call('inspect_file', { path: file })).sha256, sha(manuscript));
  const repair = await fixture(t);
  await repair.call('inspect_file', { path: file });
  await assert.rejects(repair.call('edit_file', { path: file, search: 'Alpha', replace: 'Gamma' }), /读/);
});

test('MCP shares native range gates, project memory, staged project files and direct workspace edits', async t => {
  const { root, call } = await fixture(t);
  const read = args => call('read_file', { path: file, ...args });
  await read({ find: 'Alpha' });
  await assert.rejects(call('edit_file', { path: file, search: 'Beta', replace: 'Zeta' }), /读取|范围/);
  const text = await read({ purpose: 'source' });
  await call('edit_file', { path: file, search: 'Alpha', replace: 'Gamma', baseHash: text.version });
  assert.equal((await read({ offset: 3, limit: 1 })).content, 'Gamma');
  assert.equal((await read({ view: 'project' })).content, manuscript);
  const draft = await read();
  await call('edit_draft', { path: file, search: 'Beta', replace: 'Delta', version: draft.version });
  assert.equal((await read({ startLine: 5, endLine: 5 })).content, 'Delta');
  const location = '_workspace/study.txt';
  await call('write_file', { path: location, content: 'notes' });
  assert.match((await call('read_workspace')).text, /notes/);
  await call('copy_to_project', { workspacePath: location, targetPath: 'notes.txt' });
  assert.equal((await call('read_file', { path: 'notes.txt' })).content, 'notes');
  assert.ok(!fs.existsSync(path.join(root, 'notes.txt')));
  await call('delete_file', { path: location });
  assert.ok(!fs.existsSync(path.join(root, location)));
  const { memory } = await call('save_project_memory', { title: 'Notation', content: 'Use N', pinned: true });
  assert.equal((await call('read_project_memory', { query: 'Notation' })).items[0].id, memory.id);
  assert.equal((await call('get_task_context')).memories.length, 1);
  await call('save_project_memory', { id: memory.id, action: 'delete' });
  assert.equal((await call('read_project_memory')).count, 0);
  await assert.rejects(call('finish_task', { summary: 'test' }), { code: 'COMPILE_REQUIRED' });
  await call('discard_task');
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), manuscript);
});

test('MCP plans and merges disjoint external branches without paying for an internal model', async t => {
  const { call } = await fixture(t, { config: { collaborationTier: 'full' } });
  await call('read_file', { path: file });
  const tasks = [3, 5].map((line, i) => ({ id: 'worker' + i, task: 'change wording', scope: [{ path: file, startLine: line, endLine: line }] }));
  assert.equal((await call('run_parallel_edits', { tasks })).planned, true);
  tasks[0].edits = [{ path: file, search: 'Alpha', replace: 'Gamma' }];
  tasks[1].edits = [{ path: file, search: 'Middle', replace: 'False' }];
  await assert.rejects(call('run_parallel_edits', { tasks }));
  assert.equal((await call('read_file', { path: file })).content, manuscript);
  tasks[1].edits[0].search = 'Beta';
  assert.equal((await call('run_parallel_edits', { tasks })).merged, true);
  assert.equal((await call('read_file', { path: file })).content, manuscript.replace('Alpha', 'Gamma').replace('Beta', 'False'));
  const plan = await call('plan_task_graph', { scenario: 'edit', summary: 'Review edits', agents: [] });
  assert.equal(plan.nextAction, 'continue');
  assert.deepEqual((await call('run_agent_graph', { phase: 'all' })).reports, []);
  await call('plan_task_graph', { scenario: 'edit', summary: 'Review edits', agents: ['reviewer'] });
  await assert.rejects(call('run_agent_graph', { phase: 'review' }), /模型/);
});

const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const asset = 'figs/图 6.png';
const sha = data => createHash('sha256').update(data).digest('hex');
const begin = (call, data = picture, extra = {}) =>
  call('import_asset', { targetPath: asset, sha256: sha(data), ...extra });
const send = (call, { uploadId }, data = picture, extra = {}) => call('import_asset_chunk',
  { uploadId, offset: 0, total: data.length, dataBase64: data.toString('base64'), ...extra });

test('GIF and WebP imports share the native image viewer and stay out of the original project', async t => {
  const { call, root, session } = await fixture(t);
  for (const [ext, encoded] of [['gif', 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='],
    ['webp', 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89']]) {
    const targetPath = 'figures/icon.' + ext;
    const bytes = Buffer.from(encoded, 'base64');
    await assert.rejects(send(call, await begin(call, picture, { targetPath })), { code: 'ASSET_FORMAT' });
    await send(call, await begin(call, bytes, { targetPath }), bytes);
    const info = await call('inspect_file', { path: targetPath });
    assert.ok(info.staged);
    assert.equal(info.sha256, sha(bytes));
    assert.equal((await session.call('view_image', { path: targetPath })).images[0].mediaType, 'image/' + ext);
    assert(!fs.existsSync(path.join(root, targetPath)));
  }
});

test('MCP asset protocol is private to a single extended repair task and accepts no local path', async t => {
  for (const [options, code] of [[{ extended: false }, 'EXTENDED_REQUIRED'], [{ intent: 'read' }, 'READ_ONLY']]) {
    const { info, call } = await fixture(t, options);
    assert.equal(info.permissions.tools.includes('import_asset'), false);
    await assert.rejects(begin(call), { code });
    await assert.rejects(send(call, { uploadId: 'x' }), { code });
  }
  const { call, info } = await fixture(t);
  const second = await fixture(t);
  assert(!info.permissions.tools.includes('import_asset_chunk'));
  for (const targetPath of ['../file.png', 'figs/.hidden/p.png', 'figs\\p.png', 'x.tex', '_workspace/x.png',
    'C:/x.png', 'figs/NUL.jpg', 'figs/img.pdf:stream.jpg', 'responseletter.pdf'])
    await assert.rejects(begin(call, picture, { targetPath }));
  await assert.rejects(begin(call, picture, { localPath: 'C:/file.png' }), { code: 'INVALID_ARGUMENTS' });
  const transfer = await begin(call);
  await assert.rejects(send(second.call, transfer), { code: 'UPLOAD_EXPIRED' });
  await call('task_status');
  await assert.rejects(send(call, transfer), { code: 'UPLOAD_EXPIRED' });
  const interrupted = await begin(call);
  await call('discard_task');
  await call('connect_task', { goal: 'New repair', intent: 'repair' });
  await assert.rejects(send(call, interrupted), { code: 'UPLOAD_EXPIRED' });
});

test('MCP rejects corrupt, missing, oversized or replayed data without contaminating the draft', async t => {
  const { call, root } = await fixture(t);
  const chunk = Buffer.alloc(512 * 1024);
  for (const extra of [{ total: 0 }, { offset: 2 }, { total: 20 * 1024 * 1024 + 1 },
    { dataBase64: picture.toString('base64').replace(/^./, '!') }, { path: asset }]) {
    const transfer = await begin(call);
    await assert.rejects(send(call, transfer, picture, extra), { code: 'UPLOAD_INVALID' });
    await assert.rejects(send(call, transfer), { code: 'UPLOAD_EXPIRED' });
  }
  const partial = await begin(call);
  assert.deepEqual(await send(call, partial, chunk, { total: chunk.length + 1 }), { received: chunk.length });
  await assert.rejects(send(call, partial, picture, { offset: chunk.length, total: chunk.length + picture.length }),
    { code: 'UPLOAD_INVALID' });
  await assert.rejects(send(call, await begin(call, chunk)), { code: 'HASH_MISMATCH' });
  await assert.rejects(send(call, await begin(call, picture, { targetPath: 'fake.pdf' })), { code: 'ASSET_FORMAT' });
  assert.deepEqual((await call('task_status')).files, []);
  assert(!fs.existsSync(path.join(root, 'figs')));
  const complete = await begin(call);
  const result = await send(call, complete);
  assert.equal(result.applied, false);
  assert.equal(result.staged, true);
  assert.equal(result.bytes, picture.length);
  assert.equal(result.sha256, sha(picture));
  assert.equal((await send(call, await begin(call))).changed, false);
  await assert.rejects(send(call, complete), { code: 'UPLOAD_EXPIRED' });
  assert.deepEqual((await call('task_status')).files, [asset]);
  assert.equal((await call('list_files')).files.find(f => f.path === asset).staged, true);
  await assert.rejects(call('finish_task', { summary: 'need preview' }), { code: 'COMPILE_REQUIRED' });
  await call('discard_task');
  assert(!fs.existsSync(path.join(root, 'figs')));
  assert.deepEqual(fs.readdirSync(path.join(root, '_workspace')), []);
});

test('replacement requires intent, checks the live baseline twice and supports reverting to original bytes', async t => {
  const { call, root } = await fixture(t);
  const dest = path.join(root, asset);
  const other = Buffer.from(picture);
  other[30] ^= 1;
  fs.mkdirSync(path.dirname(dest));
  fs.writeFileSync(dest, picture);
  assert.equal((await send(call, await begin(call))).staged, false);
  await assert.rejects(begin(call, other), { code: 'FILE_EXISTS' });
  const options = { overwrite: true };
  const active = await begin(call, other, options);
  fs.writeFileSync(dest, 'new version');
  await assert.rejects(send(call, active, other), { code: 'BASE_CHANGED' });
  assert.deepEqual((await call('task_status')).files, []);
  fs.writeFileSync(dest, picture);
  const replaced = await send(call, await begin(call, other, options), other);
  assert(replaced.changed && replaced.staged);
  assert.deepEqual(fs.readFileSync(dest), picture);
  await assert.rejects(begin(call), { code: 'FILE_EXISTS' });
  const reverted = await send(call, await begin(call, picture, options));
  assert(reverted.changed && !reverted.staged);
  assert.deepEqual((await call('task_status')).files, []);
  assert.deepEqual(fs.readFileSync(dest), picture);
});

const native = process.platform === 'win32' && fs.existsSync(path.join(process.env.CORELATEX_RUNTIME_DIR, 'tex/bin/windows/pdflatex.exe'));
test('real native compile → MCP review → keep one change and decline the other', { skip: !native, timeout: 150000 }, async t => {
  const { id, call, root } = await fixture(t);
  await call('read_file', { path: file });
  await call('write_file', { path: file, content: manuscript.replace('Alpha', 'A').replace('Beta', 'B') });
  const preview = await call('compile_and_preview', { pages: 'all' });
  assert.equal(preview.status, 'succeeded', JSON.stringify(preview).slice(0, 600));
  const { proposal } = await call('finish_task', { summary: 'Two changes' });
  const source = () => fs.readFileSync(path.join(root, file), 'utf8');
  assert.equal(source(), manuscript);
  const snapshot = getReviewSnapshot(id, file, proposal.id);
  const decide = (snapshot, line, action) => resolveReviewHunk(id, file, { ...snapshot, action,
    baseFrom: line, baseTo: line, docFrom: line, docTo: line });
  const next = decide(snapshot, 3, 'accept');
  assert.equal(source(), manuscript.replace('Alpha', 'A'));
  assert.ok(next.pending);
  assert.equal(decide(next, 5, 'revert').pending, false);
  assert.equal(source(), manuscript.replace('Alpha', 'A'));
  assert.equal((await call('task_status')).state, 'accepted');
});
