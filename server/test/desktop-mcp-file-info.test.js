import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inspectFile, listDirectory } from '../src/services/desktopMcpFileInfo.js';

class TestError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'cl-mcp-file-info-'));
  t.after(() => tmp.remove());
  const projectDir = path.join(tmp.path, 'project');
  fs.mkdirSync(projectDir);
  const task = { projectDir, workspaceDir: path.join(projectDir, '_workspace'), changesetBuffer: [],
    reads: new Map(), fileReads: new Map(), fileObservations: new Map(), readEvidence: new Map() };
  function write(relative, contents) {
    const file = path.join(projectDir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  }
  return { task, write, list: args => listDirectory(task, args, TestError),
    info: (file, view) => inspectFile(task, { path: file, view }, TestError) };
}

test('inspection distinguishes effective, original, empty, missing and pending deletion without granting edit coverage', async t => {
  const { task, write, info } = fixture(t);
  const before = '原稿\r\n', after = '草稿 🧪\n';
  write('main.tex', before);
  write('old.txt', '');
  task.changesetBuffer.push({ path: 'main.tex', before, after }, { path: 'old.txt', before: '', after: null });
  const expected = { path: 'main.tex', scope: 'project', view: 'effective', staged: true,
    deletionPending: false, exists: true, type: 'text', size: Buffer.byteLength(after), sha256: digest(after) };
  assert.deepEqual(await info('main.tex'), expected);
  assert.deepEqual(await info('main.tex', 'project'), { ...expected, view: 'project', staged: false,
    size: Buffer.byteLength(before), sha256: digest(before) });
  assert.deepEqual(await info('old.txt'), { ...expected, path: 'old.txt', exists: false,
    deletionPending: true, type: null, size: null, sha256: null });
  const empty = await info('old.txt', 'project');
  assert.ok(empty.exists && empty.deletionPending && !empty.staged);
  assert.equal(empty.size, 0);
  assert.equal(empty.sha256, digest(''));
  assert.deepEqual(await info('missing/new.tex'), { ...expected, path: 'missing/new.tex', staged: false,
    exists: false, type: null, size: null, sha256: null });
  for (const map of [task.reads, task.fileReads, task.readEvidence]) assert.equal(map.size, 0);
});

test('metadata hashes decoded attachment bytes and reports the locked workspace file without exposing its contents', async t => {
  const { task, write, info } = fixture(t);
  const content = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
  const file = '图表/新图.png';
  task.changesetBuffer.push({ path: file, before: null, after: content.toString('base64'), encoding: 'base64' });
  const asset = await info(file);
  assert.equal(asset.type, 'image');
  assert.equal(asset.size, content.length);
  assert.equal(asset.sha256, digest(content));
  assert.equal((await info(file, 'project')).exists, false);
  const document = '_workspace/制作中/figure.pdf';
  const bytes = Buffer.from('%PDF-1.7\nprivate content\n%%EOF');
  write(document, bytes);
  assert.deepEqual(await info(document), { path: document, scope: 'workspace', view: 'effective',
    staged: false, deletionPending: false, exists: true, type: 'pdf', size: bytes.length, sha256: digest(bytes) });
  assert.equal(task.fileObservations.get(document), digest(bytes));
});

test('custom UTF-8 sources remain text across chunk boundaries and malformed text is treated as binary', async t => {
  const { write, info } = fixture(t);
  const text = 'x'.repeat(64 * 1024 - 1) + '图';
  write('fig.tikz', text);
  const source = await info('fig.tikz');
  assert.equal(source.type, 'text');
  assert.equal(source.sha256, digest(text));
  write('truncated.tex', Buffer.from(text).subarray(0, -1));
  write('with-null-byte.tex', 'a\0b');
  assert.equal((await info('truncated.tex')).type, 'binary');
  assert.equal((await info('with-null-byte.tex')).type, 'binary');
});

test('paging merges direct children, including draft-only directories, before sorting and slicing', t => {
  const { task, write, list } = fixture(t);
  for (const file of ['a.tex', 'b.tex', 'c.tex', 'dir/file.txt', '.hidden', '.build/output.log', '_workspace/x.tex'])
    write(file, 'base');
  task.changesetBuffer.push({ path: 'a.tex', before: 'base', after: null },
    { path: 'b.tex', before: 'base', after: 'updated' }, { path: 'd.tex', before: null, after: 'new' },
    { path: 'new/sub/1.tex', before: null, after: 'one' }, { path: 'new/sub/2.tex', before: null, after: 'two' });
  const first = list({ limit: 2 });
  assert.deepEqual(first, { directory: '', offset: 0, limit: 2, total: 5, nextOffset: 2, files: [
    { path: 'b.tex', type: 'file', staged: true }, { path: 'c.tex', type: 'file', staged: false },
  ] });
  const rest = list({ directory: '', offset: first.nextOffset });
  assert.equal(rest.nextOffset, null);
  assert.deepEqual(rest.files, [{ path: 'd.tex', type: 'file', staged: true },
    { path: 'dir', type: 'directory', staged: false }, { path: 'new', type: 'directory', staged: true }]);
  assert.deepEqual(list({ directory: 'new' }).files, [{ path: 'new/sub', type: 'directory', staged: true }]);
  assert.deepEqual(list({ directory: 'new/sub' }).files.map(f => f.path), ['new/sub/1.tex', 'new/sub/2.tex']);
  assert.equal(list({ directory: 'dir', offset: 10 }).files.length, 0);
  assert.throws(() => list({ directory: 'missing' }), { code: 'NOT_FOUND' });
});

test('workspace pages reach beyond small-file previews and exclude hidden entries', t => {
  const { write, list } = fixture(t);
  assert.deepEqual(list({ directory: '_workspace' }).files, []);
  for (let i = 0; i < 107; i++) write('_workspace/' + String(i).padStart(3, '0') + '.dat', '');
  write('_workspace/.secret', '');
  const first = list({ directory: '_workspace' });
  assert.equal(first.files.length, 100);
  assert.equal(first.nextOffset, 100);
  const last = list({ directory: '_workspace', offset: 100, limit: 500 });
  assert.equal(last.total, 107);
  assert.equal(last.files.length, 7);
  assert.deepEqual(last.files.at(-1), { path: '_workspace/106.dat', type: 'file', staged: false });
  assert.equal(last.nextOffset, null);
});

test('noncanonical paths, missing-parent traversal, reserved names and invalid page controls fail closed', async t => {
  const { write, info, list } = fixture(t);
  write('dir/file.tex', 'ordinary');
  for (const relative of ['../sentinel', '/abs', 'C:/absolute', 'missing/../../other', 'dir/.state',
    '.build/output', 'dir//child', 'dir/CON', '_WORKSPACE', 'dir/_workspace/file', '_workspace/../a', 'name:stream']) {
    assert.throws(() => list({ directory: relative }), { code: 'INVALID_PATH' });
    await assert.rejects(info(relative), { code: 'INVALID_PATH' });
  }
  await assert.rejects(info('dir'), { code: 'INVALID_PATH' });
  await assert.rejects(info('dir/file.tex', 'other'), { code: 'INVALID_ARGUMENTS' });
  assert.throws(() => list({ directory: 'dir/file.tex' }), { code: 'INVALID_PATH' });
  for (const args of [{ limit: 0 }, { limit: 501 }, { offset: -1 }, { offset: 0.5 }])
    assert.throws(() => list(args), { code: 'INVALID_ARGUMENTS' });
});

test('links are excluded from listings and cannot be accessed even through existing draft paths', async t => {
  const { task, info, list, write } = fixture(t);
  const file = write('dir/original.dat', 'private');
  try {
    fs.linkSync(file, path.join(task.projectDir, 'linked.dat'));
    for (const name of ['alias', '_workspace']) fs.symlinkSync(path.dirname(file), path.join(task.projectDir, name),
      process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) return t.skip('Filesystem links unavailable');
    throw error;
  }
  task.changesetBuffer.push({ path: 'alias/new.tex', before: null, after: 'new' },
    { path: 'linked.dat', before: 'private', after: 'new' });
  assert.deepEqual(list({ offset: 0 }).files.map(f => f.path), ['dir']);
  assert.deepEqual(list({ directory: 'dir' }).files, []);
  for (const directory of ['alias', '_workspace'])
    assert.throws(() => list({ directory }), { code: 'INVALID_PATH' });
  for (const relative of ['linked.dat', 'dir/original.dat', 'alias/new.tex', '_workspace/original.dat'])
    await assert.rejects(info(relative), { code: 'INVALID_PATH' });
});

test('hashing uses bounded reads, rejects changes mid-read and observes cancellation', async t => {
  const { task, info, write } = fixture(t);
  const bytes = Buffer.alloc(256 * 1024 + 5, 0xff), target = write('large.bin', bytes);
  const open = fs.promises.open;
  let count = 0, change;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle);
    handle.read = async (buffer, ...rest) => {
      count++;
      assert.ok(buffer.length <= 64 * 1024);
      const result = await read(buffer, ...rest);
      if (change) { change(); change = undefined; }
      return result;
    };
    return handle;
  });
  const meta = await info('large.bin');
  assert.equal(meta.type, 'binary');
  assert.equal(meta.sha256, digest(bytes));
  assert.ok(count >= 5);
  change = () => fs.appendFileSync(target, 'new');
  await assert.rejects(info('large.bin'), { code: 'FILE_CHANGED' });
  const abort = new AbortController();
  task.signal = abort.signal;
  change = () => abort.abort();
  await assert.rejects(info('large.bin'), { name: 'AbortError' });
});
