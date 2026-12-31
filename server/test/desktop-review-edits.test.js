import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-review-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = root;
const { getDb, resetDb } = await import('../src/db.js');
after(() => {
  resetDb();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});
const { projectDir } = await import('../src/config.js');
const { desktopSession } = await import('../src/desktop.js');
const { createApp } = await import('../src/index.js');
const { prepareReviewCompilation } = await import('../src/services/agent/reviewCompilation.js');
const { submitMcpProposal } = await import('../src/services/desktopMcpProposals.js');
const {
  createChangeset, applyChangeset, getChangeset, getReviewBase, getReviewSnapshot, resolveReviewHunk, resolveReviewFiles,
} = await import('../src/services/agent/changesets.js');
const session = desktopSession();
const db = getDb();
let sequence = 0;

function project(files, apply = true) {
  const publicId = 'review-' + ++sequence;
  const { lastInsertRowid: id } = db.prepare('INSERT INTO projects (name, owner_id, public_id) VALUES (?,?,?)')
    .run('Review', session.user.id, publicId);
  const dir = projectDir(id);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) {
    if (file.before !== null) fs.writeFileSync(path.join(dir, file.path), file.before, file.encoding || 'utf8');
  }
  const changeset = createChangeset({ projectId: id, files });
  if (apply) assert.equal(applyChangeset(changeset.id).applied, files.length);
  return {
    id, publicId, dir,
    status: () => getChangeset(changeset.id).status,
    disk: (file = 'main.tex') => fs.readFileSync(path.join(dir, file), 'utf8'),
    snapshot: (filePath = 'main.tex') => ({ filePath, ...getReviewSnapshot(id, filePath) }),
    hunk: request => resolveReviewHunk(id, 'main.tex', { action: 'accept', ...request }),
    batch: (files, action = 'accept') => resolveReviewFiles(id, { action, files, reconcile: true }),
  };
}

const line = n => ({ baseFrom: n, baseTo: n, docFrom: n, docTo: n });
const main = { path: 'main.tex', before: 'head\nold\ntail', after: 'head\nAI\ntail' };

test('compilation overlays signed edits from both kinds of review without deciding either', () => {
  const p = project([main]);
  const plan = drafts => prepareReviewCompilation(p.id, drafts);
  assert.equal(plan(), null, 'an applied working copy alone uses the ordinary compiler');
  const file = { ...main, path: 'chapter.tex' };
  fs.writeFileSync(path.join(p.dir, file.path), file.before);
  const { id } = submitMcpProposal({ project: p, user: session.user, grantId: 'grant', taskId: 'task', files: [file] });
  const mcp = () => ({ filePath: file.path, ...getReviewSnapshot(p.id, file.path, id) });
  const edit = (snapshot, text) => ({ ...snapshot, edits: [{ ...line(2), editedText: text + '\n' }] });
  const drafts = [edit(p.snapshot(), 'internal'), edit(mcp(), 'external')];
  const preview = plan(drafts);
  assert.deepEqual(preview.staged.map(({ path, after }) => [path, after]), [
    ['main.tex', 'head\ninternal\ntail'], ['chapter.tex', 'head\nexternal\ntail'],
  ]);
  preview.assertCurrent();
  assert.equal(p.disk(), main.after);
  assert.equal(p.disk(file.path), main.before);
  assert.equal(p.status(), 'pending');
  assert.equal(getChangeset(id).status, 'pending');
  assert.deepEqual([edit(p.snapshot(), 'internal'), edit(mcp(), 'external')], drafts);
  for (const draft of drafts) {
    assert.throws(() => plan([{ ...draft, reviewProof: 'invalid' }]), { status: 409 });
    assert.throws(() => plan([{ ...draft, filePath: 'missing.tex' }]), { status: 409 });
    assert.throws(() => plan([{ ...draft, edits: [{ ...line(1), editedText: 'wrong\n' }] }]), { status: 409 });
  }
  assert.throws(() => plan([drafts[0], drafts[0]]), { status: 400 });
  assert.throws(() => plan([{ ...drafts[1], proposalId: id + 1 }]), { status: 409 });
  p.hunk({ ...p.snapshot(), ...line(2), action: 'revert' });
  assert.throws(() => preview.assertCurrent(), { status: 409 });
  assert.throws(() => plan(drafts), { status: 409 });
  assert.equal(plan().staged[0].after, file.after);
});

test('review preview preserves independent author edits and reports conflicting proposals', () => {
  const p = project([main], false);
  const staged = () => prepareReviewCompilation(p.id).staged;
  const disk = path.join(p.dir, main.path);
  fs.writeFileSync(disk, main.before + '\nmanual');
  assert.equal(staged()[0].after, main.after + '\nmanual');
  fs.writeFileSync(disk, 'head\nmanual\ntail');
  assert.throws(staged, { status: 409 });
  assert.equal(p.disk(), 'head\nmanual\ntail');
  assert.equal(p.status(), 'pending');
  createChangeset({ projectId: p.id, files: [{ ...main, after: 'another proposal' }] });
  assert.throws(staged, /同一文件有多份待审修改/);
});

test('desktop routes accept a rewritten CRLF block and revert the remaining diff without losing the rewrite', async t => {
  const p = project([{ path: 'main.tex', before: 'head\r\nold\r\nkeep\r\noriginal', after: 'head\r\nAI\r\nkeep\r\nmore AI' }]);
  const server = createApp(session).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/projects/' + p.publicId + '/review/';
  async function request(route, body, status = 200) {
    const res = await fetch(url + route, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-CoreLatex-Window': session.key },
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  const snapshot = await request('base?file=main.tex');
  const accept = { file: 'main.tex', ...snapshot, action: 'accept', ...line(2), editedText: '作者 🌱\r\n第二行\r\n' };
  const partial = await request('hunk', { ...accept, docStart: 0, docEnd: 9999 });
  assert.equal(partial.resolved, true);
  assert.equal(partial.pending, true);
  assert.equal(partial.base, 'head\r\n作者 🌱\r\n第二行\r\nkeep\r\noriginal');
  assert.equal(partial.current, 'head\r\n作者 🌱\r\n第二行\r\nkeep\r\nmore AI');
  assert.equal(p.disk(), partial.current);
  assert.equal(getReviewBase(p.id, 'main.tex'), partial.base);
  assert.notEqual(partial.reviewProof, snapshot.reviewProof);
  await request('hunk', accept, 409);
  const result = await request('resolve', { action: 'revert', files: [
    { filePath: 'main.tex', revision: partial.revision, current: partial.current },
  ] });
  assert.deepEqual(result.changesets, []);
  assert.equal(p.disk(), partial.base);
  assert.equal(getReviewBase(p.id, 'main.tex'), null);

  const next = createChangeset({ projectId: p.id, files: [
    { path: 'main.tex', before: partial.base, after: partial.base + ' again' },
  ] });
  applyChangeset(next.id);
  const { revision, current, reviewProof } = await request('base?file=main.tex');
  const accepted = await request('resolve', { action: 'accept', files: [
    { filePath: 'main.tex', revision, current, reviewProof, edits: [{ ...line(5), editedText: 'final' }] },
  ] });
  assert.equal(accepted.results[0].current, 'head\r\n作者 🌱\r\n第二行\r\nkeep\r\nfinal');
  assert.equal(p.disk(), accepted.results[0].current);
  assert.deepEqual(accepted.changesets, []);
});

test('rejecting an inserted section restores file absence or an existing empty file in both review modes', () => {
  for (const before of [null, '']) {
    for (const batch of [false, true]) {
      const p = project([{ path: 'main.tex', before, after: 'section\n' }]);
      const snapshot = p.snapshot();
      const result = batch ? p.batch([snapshot], 'revert').results[0]
        : p.hunk({ ...snapshot, ...line(1), baseTo: 0, action: 'revert' });
      assert.equal(result.pending, false);
      assert.equal(!!result.deleted, before === null);
      assert.equal(fs.existsSync(path.join(p.dir, 'main.tex')), before !== null);
      if (before !== null) assert.equal(p.disk(), '');
      assert.equal(p.status(), 'reverted');
    }
  }
});

test('added blank lines can be filled, and empty edits remove just the requested insertion', () => {
  const p = project([{ path: 'main.tex', before: 'a\nb\nc', after: 'a\n\nb\nAI\nc' }]);
  const first = p.hunk({ ...p.snapshot(), ...line(2), baseTo: 1, editedText: 'filled\n' });
  assert.equal(first.base, 'a\nfilled\nb\nc');
  assert.equal(p.disk(), 'a\nfilled\nb\nAI\nc');
  const last = p.hunk({ ...p.snapshot(), ...line(4), baseTo: 3, editedText: '' });
  assert.equal(last.resolved, true);
  assert.equal(last.pending, false);
  assert.equal(p.disk(), first.base);
  assert.equal(p.status(), 'accepted');
});

test('a stale editable hunk cannot remap across manual changes, while an ordinary decision still can', () => {
  const p = project([main]);
  const original = { ...p.snapshot(), ...line(2) };
  const changed = 'manual\n' + main.after;
  fs.writeFileSync(path.join(p.dir, 'main.tex'), changed);
  assert.throws(() => p.hunk({ ...original, editedText: 'draft\n' }), { status: 409 });
  assert.equal(p.disk(), changed);
  assert.equal(p.status(), 'pending');
  assert.equal(p.hunk(original).resolved, true);
  assert.equal(p.disk(), changed);
  assert.equal(p.status(), 'accepted');
});

test('invalid text, forged coordinates, missing proofs and edits on revert never change the file', () => {
  const p = project([main]);
  const input = { ...p.snapshot(), ...line(2), editedText: 'draft\n' };
  for (const editedText of [null, 42, [], 'broken\0\n', '\ud800\n', 'missing separator', 'wrong\r\n']) {
    assert.throws(() => p.hunk({ ...input, editedText }), { status: 400 });
  }
  for (const fields of [{ action: 'revert' }, { docFrom: '2' }, { edits: [] }]) {
    assert.throws(() => p.hunk({ ...input, ...fields }), { status: 400 });
  }
  for (const fields of [{ reviewProof: undefined }, { reviewProof: 'invalid' }, { base: '' }, { docTo: 3 }, { baseFrom: 1 }]) {
    assert.throws(() => p.hunk({ ...input, ...fields }), { status: 409 });
  }
  assert.equal(p.disk(), main.after);
  assert.equal(p.status(), 'pending');
  const deletion = project([{ ...main, after: 'head\ntail' }]);
  const edit = { ...line(2), docTo: 1, editedText: 'new\n' };
  assert.throws(() => deletion.hunk({ ...deletion.snapshot(), ...edit }), { status: 400 });
  assert.throws(() => deletion.batch([{ ...deletion.snapshot(), edits: [edit] }]), { status: 400 });
  assert.equal(deletion.disk(), 'head\ntail');
  assert.equal(deletion.hunk({ ...deletion.snapshot(), ...line(2), docTo: 1, action: 'revert' }).current, main.before);
});

test('batch edits use original coordinates in any order, accept untouched blocks and preserve empty new files', () => {
  const p = project([
    { path: 'main.tex', before: 'a\none\nb\ntwo\nc\nthree\nd', after: 'A\none\nB\ntwo\nC\nthree\nD' },
    { path: 'new.tex', before: null, after: 'created\n' },
    { ...main, path: 'plain.tex' },
  ]);
  const plain = p.snapshot('plain.tex');
  const result = p.batch([
    { ...p.snapshot(), edits: [
      { ...line(7), editedText: 'final' }, { ...line(3), editedText: '\n' }, { ...line(1), editedText: 'first\nextra\n' },
    ] },
    { ...p.snapshot('new.tex'), edits: [{ ...line(1), baseTo: 0, editedText: '' }] },
    { filePath: plain.filePath, revision: plain.revision, current: plain.current },
  ]);
  assert.equal(p.disk(), 'first\nextra\none\n\ntwo\nC\nthree\nfinal');
  assert.equal(p.disk('new.tex'), '');
  assert.equal(p.disk('plain.tex'), main.after);
  assert.equal(p.status(), 'accepted');
  assert.deepEqual(result.changesets, []);
  for (const row of result.results) {
    assert.equal(row.resolved, true);
    assert.equal(row.pending, false);
    assert.equal(row.current, p.disk(row.filePath));
    assert.equal(row.base, row.current);
  }
});

test('batch conflicts and invalid edits reject the entire decision, including with reconcile enabled', () => {
  const p = project([main, { ...main, path: 'other.tex' }]);
  const edit = { ...line(2), editedText: 'draft\n' };
  const first = { ...p.snapshot(), edits: [edit] };
  const second = p.snapshot('other.tex');
  for (const edits of [null, {}, [null], [line(2)], [edit, edit], [{ ...edit, editedText: '\0\n' }]]) {
    assert.throws(() => p.batch([first, { ...second, edits }]), { status: 400 });
  }
  assert.throws(() => p.batch([first], 'revert'), { status: 400 });
  assert.throws(() => p.batch([first, { ...second, edits: [{ ...edit, baseTo: 3 }] }]), { status: 409 });
  assert.throws(() => p.batch([first, { ...second, reviewProof: first.reviewProof, edits: [edit] }]), { status: 409 });
  const changed = 'manual\n' + main.after;
  fs.writeFileSync(path.join(p.dir, 'other.tex'), changed);
  assert.throws(() => p.batch([first, { ...second, edits: [edit] }]), { status: 409 });
  assert.throws(() => p.batch([first, second]), { status: 409 });
  assert.equal(p.batch([p.snapshot(), second]).synchronized, true);
  assert.equal(p.disk(), main.after);
  assert.equal(p.disk('other.tex'), changed);
  assert.equal(p.status(), 'pending');
  assert.equal(p.snapshot().reviewProof, first.reviewProof);
});

test('a database failure rolls back both file writes and their review state', () => {
  const p = project([main, { ...main, path: 'other.tex' }]);
  const inputs = [p.snapshot(), p.snapshot('other.tex')];
  db.exec("CREATE TEMP TRIGGER fail_review BEFORE UPDATE OF status ON changeset_files WHEN NEW.file_path='other.tex' BEGIN SELECT RAISE(ABORT, 'stop review'); END");
  try {
    assert.throws(() => p.batch(inputs.map(input => ({ ...input, edits: [{ ...line(2), editedText: 'draft\n' }] }))), /stop review/);
  } finally {
    db.exec('DROP TRIGGER fail_review');
  }
  assert.equal(p.status(), 'pending');
  for (const input of inputs) {
    assert.equal(p.disk(input.filePath), main.after);
    assert.deepEqual(p.snapshot(input.filePath), input);
  }
});

test('an external save during staging survives and rolls back earlier files in the same batch', t => {
  const p = project([main, { ...main, path: 'other.tex' }]);
  const inputs = [p.snapshot(), p.snapshot('other.tex')];
  const rename = fs.renameSync;
  const other = path.join(p.dir, 'other.tex');
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === other) fs.writeFileSync(other, 'external edit');
    return rename(from, to);
  });
  assert.throws(() => p.batch(inputs.map(input => ({ ...input, edits: [{ ...line(2), editedText: 'draft\n' }] }))), { status: 409 });
  assert.equal(p.disk(), main.after);
  assert.equal(p.disk('other.tex'), 'external edit');
  assert.equal(p.status(), 'pending');
  assert.deepEqual(p.snapshot(), inputs[0]);
});

test('unapplied proposals and binary changes cannot become editable text reviews', () => {
  const edit = { ...line(1), editedText: 'draft' };
  const proposed = project([main], false);
  const binary = project([{ path: 'main.tex', encoding: 'base64', before: 'QQ==', after: 'Qg==' }], false);
  for (const p of [proposed, binary]) {
    const snapshot = p.snapshot();
    assert.throws(() => p.hunk({ ...snapshot, ...edit }), { status: 409 });
    assert.throws(() => p.batch([{ ...snapshot, edits: [edit] }]), { status: p === binary ? 400 : 409 });
    assert.equal(p.status(), 'pending');
    assert.equal(p.disk(), p === binary ? 'A' : main.before);
  }
});
