import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex 项目管理 '));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = temp;
const { getDb, resetDb } = await import('../src/db.js');
after(() => {
  resetDb();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
});
const { PROJECTS_DIR, projectDir } = await import('../src/config.js');
const { createProject, renameProject, changeProjectState } = await import('../src/services/projectManagement.js');
const { createRun, startRun, runSnapshot } = await import('../src/services/agent/runs.js');
const { writeProjectZip } = await import('../src/services/projectArchive.js');
const { default: router } = await import('../src/routes/projects.js');
const db = getDb();
const account = name => db.prepare("INSERT INTO users(username,password_hash) VALUES(?, '!') RETURNING *").get(name);
const owner = account('owner'), editor = account('editor'), viewer = account('viewer');
const row = id => db.prepare('SELECT * FROM projects WHERE id=?').get(id);
const main = id => fs.readFileSync(path.join(projectDir(id), 'main.tex'), 'utf8');

test('project creation preserves the desktop starter, TeX escapes and engine selection', () => {
  const english = createProject(owner, '  Paper  ');
  assert.equal(english.name, 'Paper');
  assert.equal(english.owner_id, owner.id);
  assert.equal(english.tex_version, 'system');
  assert.equal(english.compile_engine, 'pdflatex');
  assert.match(english.public_id, /^[\w-]{12}$/);
  assert.ok(main(english.id).includes('\\title{Paper}'));
  const article = createProject(owner, '中文 & 50% $1_# \\input{x}^~');
  assert.deepEqual(row(article.id), article);
  assert.equal(article.compile_engine, 'xelatex');
  const original = main(article.id);
  assert.ok(original.includes('\\documentclass[11pt,fontset=yinshui]{ctexart}'));
  assert.ok(original.includes('\\title{中文 \\& 50\\% \\$1\\_\\# \\textbackslash{}input\\{x\\}\\textasciicircum{}\\textasciitilde{}}'));
  const renamed = renameProject(owner, article.public_id, '  Revised  ');
  assert.equal(renamed.name, 'Revised');
  assert.equal(renamed.public_id, article.public_id);
  assert.equal(renamed.compile_engine, article.compile_engine);
  assert.equal(main(article.id), original);
  assert.deepEqual(row(article.id), renamed);
});

test('creation and rename validate titles consistently, honor quota and use public IDs', () => {
  const project = createProject(owner, 'a'.repeat(120));
  for (const name of ['', ' \t ', 'b'.repeat(121), 'x\0y', '\ud800', null, 42]) {
    assert.throws(() => createProject(owner, name), { status: 400 });
    assert.throws(() => renameProject(owner, project.public_id, name), { status: 400 });
  }
  assert.throws(() => renameProject(owner, String(project.id), 'hidden'), { status: 404 });
  assert.throws(() => createProject({ ...owner, project_quota: 0 }, 'over quota'), { status: 403 });
  assert.deepEqual(row(project.id), project);
});

test('failed creation rolls back both the row and new files without touching an existing directory', t => {
  const dirs = fs.readdirSync(PROJECTS_DIR);
  const count = () => db.prepare('SELECT count(*) FROM projects').pluck().get();
  const before = count();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    write(file, ...args);
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  }, { times: 1 });
  assert.throws(() => createProject(owner, '磁盘已满'), { status: 507 });
  assert.equal(count(), before);
  assert.deepEqual(fs.readdirSync(PROJECTS_DIR), dirs);

  const next = db.prepare("SELECT seq+1 FROM sqlite_sequence WHERE name='projects'").pluck().get();
  const dir = projectDir(next);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'main.tex'), 'keep this');
  try {
    assert.throws(() => createProject(owner, 'conflict'), { status: 409 });
    assert.equal(main(next), 'keep this');
    assert.equal(count(), before);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('editors may archive, only owners may rename or move to trash, and restore preserves files and archival state', async () => {
  const { id, public_id: key } = createProject(owner, 'Shared');
  const original = main(id);
  const member = db.prepare('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)');
  member.run(id, editor.id, 'editor');
  member.run(id, viewer.id, 'viewer');
  for (const user of [editor, viewer]) {
    assert.throws(() => renameProject(user, key, 'other title'), { status: 403 });
    for (const action of ['delete', 'restore']) await assert.rejects(changeProjectState(user, key, action), { status: 403 });
  }
  await assert.rejects(changeProjectState(viewer, key, 'archive'), { status: 403 });
  assert.equal((await changeProjectState(editor, key, 'archive')).archived, 1);
  assert.throws(() => renameProject(owner, key, 'archived'), { status: 403 });
  await assert.rejects(changeProjectState(viewer, key, 'unarchive'), { status: 403 });
  const trashed = await changeProjectState(owner, key, 'delete');
  assert.equal(trashed.deleted, 1);
  assert.equal(trashed.archived, 1);
  assert.deepEqual(trashed, row(id));
  assert.throws(() => renameProject(owner, key, 'deleted'), { status: 403 });
  await assert.rejects(changeProjectState(owner, key, 'purge'), { status: 400 });
  const restored = await changeProjectState(owner, key, 'restore');
  assert.equal(restored.deleted, 0);
  assert.equal(restored.archived, 1);
  assert.equal((await changeProjectState(editor, key, 'unarchive')).archived, 0);
  assert.equal(main(id), original);
});

test('archive and trash wait for affected runs to stop', async () => {
  for (const action of ['archive', 'delete']) {
    const project = createProject(owner, action);
    const chat = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project.id, owner.id);
    const run = createRun({ projectId: project.id, userId: owner.id, chatId: chat.lastInsertRowid });
    startRun(run, () => once(run.controller.signal, 'abort'));
    await changeProjectState(owner, project.public_id, action);
    assert.equal(runSnapshot(run.id).state, 'cancelled');
  }
});

test('HTTP project routes share creation, atomic setting updates and lifecycle operations', async t => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = owner; next(); });
  app.use('/api/projects', router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const request = async (url, body, status = 200, method = 'POST') => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/projects' + url, {
      method, ...(body instanceof FormData ? { body } : {
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const { project } = await request('/', { name: '新项目' }, 201);
  assert.equal(project.compileEngine, 'xelatex');
  const url = '/' + project.publicId;
  for (const patch of [{ name: 'x'.repeat(121) }, { name: 'partial', compileEngine: 'bogus' },
    { name: 'partial', mainFile: '../outside.tex' }]) await request(url, patch, 400, 'PATCH');
  await request(url, { name: 'partial', mainFile: 'absent.tex' }, 404, 'PATCH');
  assert.equal(row(project.id).name, '新项目');
  await request(url, { name: 'Renamed', compileEngine: 'pdflatex' }, 200, 'PATCH');
  assert.equal(row(project.id).name, 'Renamed');
  assert.equal(row(project.id).compile_engine, 'pdflatex');
  for (const action of ['archive', 'unarchive', 'delete', 'restore']) {
    assert.deepEqual(await request(url + '/' + action), { ok: true });
    assert.equal(row(project.id).archived, Number(action === 'archive'));
    assert.equal(row(project.id).deleted, Number(action === 'delete'));
  }

  // Imports may already supply main.tex, or have no TeX file at all.
  for (const name of ['main.tex', 'notes.txt']) {
    const output = new PassThrough(), chunks = [];
    output.on('data', chunk => chunks.push(chunk));
    await writeProjectZip([{ name, type: 'file', contents: Buffer.from('imported') }], output);
    const data = new FormData();
    data.set('name', '导入');
    data.set('file', new Blob(chunks), 'test.zip');
    const imported = (await request('/import', data, 201)).project;
    if (name === 'main.tex') assert.equal(main(imported.id), 'imported');
    else {
      assert.ok(main(imported.id).includes('\\title{导入}'));
      assert.equal(imported.compileEngine, 'xelatex');
    }
  }
});
