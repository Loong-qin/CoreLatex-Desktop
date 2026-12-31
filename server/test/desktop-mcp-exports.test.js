import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as unzipper from 'unzipper';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex MCP 导出 '));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = path.join(temp, 'data');
process.env.CORELATEX_DOWNLOADS_DIR = path.join(temp, 'downloads');
const { getDb, resetDb } = await import('../src/db.js');
after(() => {
  resetDb();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
});
const { projectDir } = await import('../src/config.js');
const { publishBuild } = await import('../src/services/buildArtifacts.js');
const { exportDesktopProject } = await import('../src/services/desktopMcpExports.js');
const { McpError } = await import('../src/services/desktopMcpError.js');
const db = getDb();
const user = db.prepare("INSERT INTO users(username, password_hash) VALUES('export-test', '!')").run().lastInsertRowid;
const pdf = Buffer.from('%PDF-1.5\n% saved\n%%EOF\n');

function fixture(name = '我的论文') {
  const project = db.prepare('INSERT INTO projects(name,owner_id) VALUES(?,?) RETURNING *').get(name, user);
  const root = projectDir(project.id);
  const downloads = process.env.CORELATEX_DOWNLOADS_DIR = path.join(temp, '下载 ' + project.id);
  const entries = () => fs.existsSync(downloads) ? fs.readdirSync(downloads).sort() : [];
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const main = write('main.tex', 'saved manuscript');
  const publish = (bytes = pdf) => {
    const jobId = db.prepare("INSERT INTO compile_jobs(project_id,status,published_pdf) VALUES(?,'success',1)")
      .run(project.id).lastInsertRowid;
    publishBuild(root, jobId, write('.build/work/main.pdf', bytes));
    return { jobId, file: path.join(root, '.build/published', String(jobId), 'document.pdf') };
  };
  const save = (kind, options = {}) => exportDesktopProject(project, { kind, verify() {}, ...options });
  return { project, root, downloads, entries, write, main, publish, save };
}

test('ZIP keeps saved visible files and only includes workspace on request', async () => {
  const { write, downloads, entries, save } = fixture();
  const binary = Buffer.from([0, 255, 200, 1]);
  write('插图/a.png', binary);
  write('_workspace/notes.tex', 'private');
  write('parts/_Workspace/scratch.tex', 'private');
  write('.build/work/main.pdf', pdf);
  write('.preview/main.tex', 'draft');
  write('.secret', 'hidden');
  const archive = await save('zip', { path: path.join(temp, 'elsewhere.zip') });
  assert.deepEqual(archive, {
    kind: 'zip', source: 'project', includeWorkspace: false, fileName: '我的论文.zip',
    path: path.join(downloads, '我的论文.zip'), bytes: fs.statSync(archive.path).size,
  });
  const files = async file => (await unzipper.Open.file(file)).files.filter(item => item.type === 'File');
  const publicFiles = await files(archive.path);
  assert.deepEqual(publicFiles.map(f => f.path).sort(), ['main.tex', '插图/a.png']);
  assert.deepEqual(await publicFiles.find(f => f.path === '插图/a.png').buffer(), binary);
  assert.equal((await publicFiles.find(f => f.path === 'main.tex').buffer()).toString(), 'saved manuscript');
  const full = await save('zip', { includeWorkspace: true });
  assert.equal(full.includeWorkspace, true);
  assert.deepEqual((await files(full.path)).map(f => f.path).sort(),
    ['_workspace/notes.tex', 'main.tex', 'parts/_Workspace/scratch.tex', '插图/a.png']);
  assert.deepEqual(entries(), ['我的论文 (1).zip', '我的论文.zip']);
});

test('concurrent downloads keep earlier files intact and sanitize Windows filenames', async () => {
  const { project, downloads, entries, save } = fixture('CON');
  fs.mkdirSync(downloads);
  const existing = path.join(downloads, '_CON.zip');
  fs.writeFileSync(existing, 'keep me');
  const copies = await Promise.all([save('zip'), save('zip')]);
  assert.deepEqual(copies.map(c => c.fileName).sort(), ['_CON (1).zip', '_CON (2).zip']);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'keep me');
  project.name = '..\\..\\C:/bad*name?;\u202e.exe\u0000' + '论文'.repeat(80);
  const archive = await save('zip');
  assert.equal(path.dirname(archive.path), downloads);
  assert.doesNotMatch(archive.fileName, /[<>:"/\\|?*\p{Cc}\p{Cf}]|^\./u);
  assert.ok(Buffer.byteLength(archive.fileName) <= 255);
  assert.equal(entries().length, 4);
});

test('PDF requires the most recent published job and rejects newer saved sources or failed builds', async () => {
  const { project, write, save, entries, publish } = fixture();
  write('.build/main.pdf', pdf);
  write('.preview/main.pdf', pdf);
  await assert.rejects(save('pdf'), { code: 'COMPILE_REQUIRED' });
  const { jobId } = publish();
  write('_workspace/new.txt', 'private');
  const file = await save('pdf');
  assert.equal(file.source, 'published');
  assert.equal(file.jobId, jobId);
  assert.equal(file.fileName, '我的论文.pdf');
  assert.equal(file.bytes, pdf.length);
  assert.deepEqual(fs.readFileSync(file.path), pdf);

  const chapter = write('chapters/new.tex', 'changed');
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(chapter, later, later);
  await assert.rejects(save('pdf'), { code: 'COMPILE_STALE' });
  fs.unlinkSync(chapter);
  await assert.rejects(save('pdf', { verify: () => publish() }), { code: 'COMPILE_STALE' });
  db.prepare("INSERT INTO compile_jobs(project_id,status) VALUES(?,'failed')").run(project.id);
  await assert.rejects(save('pdf'), { code: 'COMPILE_STALE' });
  assert.deepEqual(entries(), [file.fileName]);
});

test('PDF refuses invalid, missing or replaced artifacts and changed compile settings', async () => {
  const { entries, publish, save, project } = fixture();
  const { file } = publish('not a PDF');
  await assert.rejects(save('pdf'), { code: 'COMPILE_STALE' });
  fs.unlinkSync(file);
  await assert.rejects(save('pdf'), { code: 'COMPILE_STALE' });
  const build = publish();
  await assert.rejects(save('pdf', { verify: () => fs.appendFileSync(build.file, 'changed') }), { code: 'COMPILE_STALE' });
  publish();
  db.prepare("UPDATE projects SET tex_version='2024' WHERE id=?").run(project.id);
  await assert.rejects(save('pdf'), { code: 'COMPILE_STALE' });
  assert.deepEqual(entries(), []);
});

test('preview downloads use the task snapshot, await validation and never create a formal build', async t => {
  const { project, write, entries, save } = fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-pdf-preview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const previewPath = path.join(dir, 'document.pdf');
  fs.writeFileSync(previewPath, pdf);
  await assert.rejects(save('pdf', { previewPath: write('.preview/document.pdf', pdf) }), { code: 'INVALID_PATH' });
  await assert.rejects(save('pdf', { previewPath, async verify() {
    await new Promise(resolve => setImmediate(resolve));
    throw new McpError('COMPILE_STALE', 'changed');
  } }), { code: 'COMPILE_STALE' });
  assert.deepEqual(entries(), []);
  const result = await save('pdf', { previewPath });
  assert.equal(result.source, 'preview');
  assert.equal(result.fileName, '我的论文-预览.pdf');
  assert.deepEqual(fs.readFileSync(result.path), pdf);
  assert.deepEqual(entries(), [result.fileName]);
  assert.equal(db.prepare('SELECT count(*) FROM compile_jobs WHERE project_id=?').pluck().get(project.id), 0);
});

test('authorization loss and cancellation before publication leave no partial downloads', async () => {
  const { save, publish, entries } = fixture();
  publish();
  const denied = new McpError('REVOKED', 'revoked');
  for (const kind of ['zip', 'pdf']) {
    await assert.rejects(save(kind, { verify() { throw denied; } }), denied);
    const controller = new AbortController();
    await assert.rejects(save(kind, {
      signal: controller.signal, verify() { controller.abort(); },
    }), { name: 'AbortError' });
    await assert.rejects(save(kind, { signal: controller.signal }), { name: 'AbortError' });
    assert.deepEqual(entries(), []);
  }
});

test('aborting a ZIP while its source is streaming also removes the partial download', async t => {
  const { save, main, write, entries } = fixture();
  write('main.tex', Buffer.alloc(512 * 1024, 'a'));
  const controller = new AbortController();
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, ...args) => {
    const file = await open(name, ...args);
    if (name === main) {
      const read = file.createReadStream.bind(file);
      t.mock.method(file, 'createReadStream', () => read().once('data', () => controller.abort()));
    }
    return file;
  });
  await assert.rejects(save('zip', { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(entries(), []);
});

test('unexpected changes to a staged download prevent publication', async () => {
  const { entries, downloads, save } = fixture();
  await assert.rejects(save('zip', { verify() {
    const [part] = entries();
    assert.match(part, /\.part$/);
    fs.appendFileSync(path.join(downloads, part), 'changed');
  } }), { code: 'EXPORT_FAILED' });
  assert.deepEqual(entries(), []);
});

test('exports reject hard links and directory junctions, including a linked destination', async t => {
  const { root, downloads, main, publish, write, save, entries } = fixture();
  const linked = path.join(root, 'linked');
  const { file } = publish();
  fs.unlinkSync(file);
  const other = fs.mkdtempSync(path.join(temp, 'outside-'));
  const alias = path.join(root, '.alias');
  try {
    fs.linkSync(write('.private.pdf', pdf), file);
    fs.linkSync(main, linked);
    fs.symlinkSync(other, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) return t.skip('Filesystem links are unavailable');
    throw error;
  }
  await assert.rejects(save('pdf'), { code: 'INVALID_PATH' });
  await assert.rejects(save('zip'), { status: 403 });
  fs.unlinkSync(linked);
  fs.renameSync(alias, linked);
  await assert.rejects(save('zip'), { status: 403 });
  assert.deepEqual(entries(), []);
  fs.rmdirSync(downloads);
  fs.symlinkSync(other, downloads, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(save('zip'), { code: 'INVALID_PATH' });
  assert.deepEqual(fs.readdirSync(other), []);
});
