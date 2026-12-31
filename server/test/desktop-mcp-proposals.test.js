import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-mcp-review-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = root;
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { desktopSession } = await import('../src/desktop.js');
const { submitMcpProposal, mcpProposalStatus, resumeMcpDraft, verifyMcpFiles } = await import('../src/services/desktopMcpProposals.js');
const { publishInterruptedDrafts } = await import('../src/services/agent/draftPersistence.js');
const {
  acceptChangeset, applyChangeset, createChangeset, getChangeset, getFileDiff, getReviewBase, getReviewSnapshot,
  listChangesets, migratePendingReviews, pendingChangesetState, resolveReviewFiles, resolveReviewHunk,
  restoreDeletedFile, revertChangeset, revisePendingChangeset,
} = await import('../src/services/agent/changesets.js');
after(() => {
  resetDb();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

const session = desktopSession();
const { user } = session;
const main = { path: 'main.tex', before: 'Title\r\n原稿\r\nEnd\r\n', after: 'Title\r\n修订\r\nEnd\r\n' };
const bib = { path: 'refs/new.bib', before: null, after: '@book{book, title={Example}}\n' };
function task(files = [main]) {
  const { lastInsertRowid: id } = getDb().prepare('INSERT INTO projects(name,owner_id) VALUES(?,?)').run('MCP', user.id);
  const dir = projectDir(id);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) {
    if (file.before === null) continue;
    const abs = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file.before, file.encoding || 'utf8');
  }
  return { project: { id }, user, grantId: 'grant-' + id, taskId: 'task-one', files };
}

const target = (ctx, file = main) => path.join(projectDir(ctx.project.id), file.path);
const read = (ctx, file) => fs.readFileSync(target(ctx, file), 'utf8');
const item = (id, file = main) => ({ id, filePath: file.path, expectedRevision: 0 });
const batch = (ctx, proposals, action = 'accept') => resolveReviewFiles(ctx.project.id, { action, files: [], proposals });

async function projectRequest(t, ctx) {
  const { createApp } = await import('../src/index.js');
  const publicId = 'mcp-routes-' + ctx.project.id;
  getDb().prepare("UPDATE projects SET public_id=? WHERE id=?").run(publicId, ctx.project.id);
  const app = createApp(session);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    app.locals.closeMcp?.();
    await new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port + '/api/projects/' + publicId + '/';
  return (url, body, key = session.key) => fetch(root + url, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-CoreLatex-Window': key },
  });
}

test('desktop merge routes restrict acceptance to the author window and never expose task identifiers', async t => {
  const ctx = task([main, bib]);
  const { id } = submitMcpProposal(ctx);
  const cs = 'changesets/' + id;
  const request = await projectRequest(t, ctx);
  const summary = await (await request('changesets')).json();
  assert.equal(summary.changesets[0].manualOnly, true);
  assert.equal(JSON.stringify(summary).includes(ctx.taskId), false);
  assert.equal(JSON.stringify(summary).includes(ctx.grantId), false);
  assert.equal((await request(cs + '/apply', item(id))).status, 409);
  assert.equal((await request(cs + '/accept', item(id))).status, 409);
  const { reviewedContentHash } = await (await request(cs + '/diff?file=main.tex')).json();
  const approval = { ...item(id), reviewedContentHash };
  assert.equal((await request(cs + '/accept', approval, 'invalid')).status, 403);
  assert.equal(read(ctx), main.before);
  assert.equal((await request(cs + '/accept', approval)).status, 200);
  assert.equal(read(ctx), main.after);
  assert.equal((await request('review/resolve-batch', {
    action: 'revert', files: [], proposals: [item(id, bib)],
  })).status, 200);
  assert.equal(fs.existsSync(target(ctx, bib)), false);
  assert.deepEqual(mcpProposalStatus(ctx).files.map(row => row.status), ['accepted', 'reverted']);
});

const lines = { path: main.path, before: 'a\r\nold\r\nb\r\nend', after: 'a\r\nnew\r\nb\r\nsuggestion' };
const line = n => ({ baseFrom: n, baseTo: n, docFrom: n, docTo: n });
const insert = { ...line(1), baseTo: 0 };
const snapshot = (ctx, id, file = main) => getReviewSnapshot(ctx.project.id, file.path, id);
function hunk(ctx, observed, fields, file = main) {
  return resolveReviewHunk(ctx.project.id, file.path, { action: 'accept', ...observed, ...fields });
}

test('only an explicit MCP review can edit and accept a hunk, then reject the rest after restart', async t => {
  const ctx = task([lines]);
  const { id } = submitMcpProposal(ctx);
  const request = await projectRequest(t, ctx);
  const base = 'review/base?file=main.tex';
  const url = base + '&proposalId=' + id;
  assert.equal((await (await request(base)).json()).pending, false);
  for (const value of ['', '0', '-5', '1.5', 'true', id + '&proposalId=' + id])
    assert.equal((await request(base + '&proposalId=' + value)).status, 400);
  const original = await (await request(url)).json();
  assert.equal(original.pending, true);
  assert.equal(original.proposalId, id);
  assert.equal(original.base, lines.before);
  assert.equal(original.current, lines.after);
  assert.equal(original.missing, false);
  assert.ok(original.reviewProof);
  const before = getFileDiff(id, main.path);
  const accept = { ...original, file: main.path, action: 'accept', ...line(2), editedText: '修改\r\n两行\r\n' };
  assert.equal((await request('review/hunk', accept, 'invalid')).status, 403);
  assert.equal((await request('review/hunk', { ...accept, proposalId: undefined })).status, 409);
  assert.equal(read(ctx), lines.before);
  const partial = await (await request('review/hunk', accept)).json();
  assert.equal(partial.resolved, true);
  assert.equal(partial.pending, true);
  assert.equal(partial.base, 'a\r\n修改\r\n两行\r\nb\r\nend');
  assert.equal(partial.current, 'a\r\n修改\r\n两行\r\nb\r\nsuggestion');
  assert.equal(read(ctx), partial.base);
  assert.notEqual(partial.reviewProof, original.reviewProof);
  assert.ok(partial.revision > original.revision);
  const [cs] = partial.changesets;
  assert.equal(cs.manualOnly, true);
  assert.equal(cs.applied, false);
  assert.ok(cs.proposalRevision > before.proposalRevision);
  assert.deepEqual(cs.files, [{ filePath: main.path, status: 'pending', applied: false,
    adds: 1, dels: 1, reviewRevision: 1, partiallyAccepted: true, binary: false }]);
  assert.equal((await request('review/hunk', accept)).status, 409);
  assert.throws(() => acceptChangeset(id, main.path, cs.proposalRevision, before.reviewedContentHash), { status: 409 });
  assert.throws(() => batch(ctx, [item(id)]), { status: 409 });
  assert.throws(() => revertChangeset(id, main.path, 0), { status: 409 });
  assert.throws(() => applyChangeset(id), { status: 409 });

  resetDb();
  migratePendingReviews();
  const resumed = await (await request(url)).json();
  assert.equal(resumed.reviewProof, partial.reviewProof);
  assert.equal(resumed.current, partial.current);
  assert.equal(resumed.base, read(ctx));
  assert.equal(getReviewBase(ctx.project.id, main.path), null);
  assert.equal(submitMcpProposal(ctx).status, 'pending');
  assert.equal(getFileDiff(id, main.path).before, partial.base);
  assert.equal(getFileDiff(id, main.path).after, partial.current);
  const rejected = await (await request('review/hunk', {
    ...resumed, file: main.path, action: 'revert', ...line(5),
  })).json();
  assert.equal(rejected.pending, false);
  assert.equal(rejected.proposalId, id);
  assert.equal(rejected.missing, false);
  assert.equal(rejected.current, partial.base);
  assert.deepEqual(rejected.changesets, []);
  assert.equal(read(ctx), partial.base);
  assert.equal(getFileDiff(id, main.path).before, lines.before);
  assert.equal(getFileDiff(id, main.path).after, partial.base);
  assert.deepEqual(mcpProposalStatus(ctx), { id, status: 'accepted', files: [{ path: main.path, status: 'accepted' }] });
  assert.equal((await request(url)).status, 409);
});

test('review proofs require the exact proposal, file, snapshot and hunk even for unedited decisions', () => {
  const twin = { ...lines, path: 'other.tex' };
  const ctx = task([lines, twin]);
  const { id } = submitMcpProposal(ctx);
  const before = snapshot(ctx, id);
  const agent = createChangeset({ projectId: ctx.project.id, files: [lines] });
  assert.throws(() => snapshot(task(), id), { status: 404 });
  assert.throws(() => snapshot(ctx, id, bib), { status: 409 });
  assert.throws(() => snapshot(ctx, agent.id), { status: 409 });
  assert.throws(() => hunk(ctx, before, { ...line(2), proposalId: agent.id }), { status: 409 });
  assert.throws(() => batch(ctx, [{ ...item(agent.id), ...before, edits: [] }]), { status: 400 });
  assert.throws(() => hunk(ctx, before, line(2), twin), { status: 409 });
  for (const action of ['accept', 'revert']) {
    for (const fields of [{ reviewProof: undefined }, { reviewProof: 'forged' }, { revision: before.revision + 1 },
      { current: 'unreviewed' }, { base: '' }, { missing: true }, { docTo: 4 }]) {
      assert.throws(() => hunk(ctx, before, { ...line(2), action, ...fields }), { status: 409 });
    }
  }
  assert.throws(() => hunk(ctx, before, { ...line(2), action: 'revert', editedText: 'draft\r\n' }), { status: 400 });
  assert.throws(() => hunk(ctx, before, { ...line(2), editedText: 'bad EOL\n' }), { status: 400 });
  assert.throws(() => hunk(ctx, before, { ...line(4), editedText: 'x'.repeat(1024 * 1024) }), { status: 413 });
  assert.equal(read(ctx), lines.before);
  assert.equal(read(ctx, twin), lines.before);
  assert.deepEqual(snapshot(ctx, id), before);
  applyChangeset(agent.id);
  assert.throws(() => snapshot(ctx, id), { status: 409 });
  assert.throws(() => hunk(ctx, before, line(2)), { status: 409 });
});

test('new files stay absent until accepted, and a missing file cannot share approval with a zero-byte file', () => {
  const empty = { ...bib, path: 'other/empty.tex', after: '' };
  const ctx = task([bib, empty]);
  const { id } = submitMcpProposal(ctx);
  const first = snapshot(ctx, id, bib);
  assert.equal(first.missing, true);
  assert.equal(first.base, '');
  assert.equal(first.current, bib.after);
  assert.equal(fs.existsSync(path.dirname(target(ctx, bib))), false);
  fs.mkdirSync(path.dirname(target(ctx, bib)));
  fs.writeFileSync(target(ctx, bib), '');
  assert.throws(() => hunk(ctx, first, insert, bib), { status: 409 });
  assert.equal(read(ctx, bib), '');
  const existing = snapshot(ctx, id, bib);
  assert.equal(existing.missing, false);
  assert.notEqual(existing.reviewProof, first.reviewProof);
  assert.equal(hunk(ctx, existing, { ...insert, action: 'revert' }, bib).missing, false);
  assert.equal(read(ctx, bib), '');
  const blank = snapshot(ctx, id, empty);
  assert.equal(blank.pending, true);
  assert.equal(blank.missing, true);
  batch(ctx, [{ ...item(id, empty), ...blank, expectedRevision: getChangeset(id).proposalRevision, edits: [] }]);
  assert.equal(read(ctx, empty), '');
  for (const action of ['accept', 'revert']) {
    const fresh = task([bib]);
    const pending = snapshot(fresh, submitMcpProposal(fresh).id, bib);
    const result = hunk(fresh, pending, { ...insert, action, ...(action === 'accept' && { editedText: 'author' }) }, bib);
    assert.equal(result.missing, action === 'revert');
    assert.equal(result.pending, false);
    assert.equal(result.current, result.base);
    assert.equal(result.base, action === 'accept' ? 'author' : '');
    if (action === 'accept') assert.equal(read(fresh, bib), 'author');
    else assert.equal(fs.existsSync(path.dirname(target(fresh, bib))), false);
  }
});

test('rejecting a hunk invalidates whole-file approvals and never revives it after an external save', () => {
  const ctx = task([lines]);
  const { id } = submitMcpProposal(ctx);
  const original = snapshot(ctx, id);
  const first = hunk(ctx, original, { ...line(2), action: 'revert' });
  assert.equal(read(ctx), lines.before);
  assert.equal(first.current, 'a\r\nold\r\nb\r\nsuggestion');
  assert.equal(first.changesets[0].files[0].partiallyAccepted, undefined);
  assert.throws(() => batch(ctx, [item(id)]), { status: 409 });
  const decision = { ...item(id), expectedRevision: first.changesets[0].proposalRevision };
  assert.throws(() => batch(ctx, [{ ...decision, ...original, edits: [] }]), { status: 409 });
  const manual = 'Author\r\n' + lines.before;
  fs.writeFileSync(target(ctx), manual);
  assert.throws(() => hunk(ctx, first, line(4)), { status: 409 });
  assert.throws(() => batch(ctx, [decision]), { status: 409 });
  assert.throws(() => batch(ctx, [{ ...decision, ...first, edits: [] }]), { status: 409 });
  assert.equal(read(ctx), manual);
  const latest = snapshot(ctx, id);
  assert.equal(latest.base, manual);
  assert.equal(latest.current, 'Author\r\n' + first.current);
  batch(ctx, [{ ...decision, ...latest, edits: [] }]);
  assert.equal(read(ctx), latest.current);
  assert.equal(getFileDiff(id, main.path).after, latest.current);
});

test('an accepted deletion and a rejected replacement persist through final whole-file acceptance', () => {
  const three = { path: main.path, before: 'a\nold\nb\nkeep\nc\nextra\nd', after: 'a\nb\nreplace\nc\nnew\nd' };
  const ctx = task([three]);
  const { id } = submitMcpProposal(ctx);
  const first = hunk(ctx, snapshot(ctx, id), { ...line(2), docTo: 1 });
  assert.equal(read(ctx), 'a\nb\nkeep\nc\nextra\nd');
  const preview = getFileDiff(id, main.path);
  const second = hunk(ctx, first, { ...line(3), action: 'revert' });
  assert.equal(read(ctx), first.base);
  assert.equal(second.changesets[0].files[0].partiallyAccepted, true);
  assert.equal(second.current, 'a\nb\nkeep\nc\nnew\nd');
  const latest = getFileDiff(id, main.path);
  assert.equal(latest.before, first.base);
  assert.equal(latest.after, second.current);
  assert.throws(() => acceptChangeset(id, main.path, latest.proposalRevision, preview.reviewedContentHash), { status: 409 });
  acceptChangeset(id, main.path, latest.proposalRevision, latest.reviewedContentHash);
  assert.equal(read(ctx), second.current);
  assert.equal(getFileDiff(id, main.path).before, three.before);
  assert.equal(getFileDiff(id, main.path).after, second.current);
});

test('a save during hunk installation wins without advancing review state', t => {
  const ctx = task([lines]);
  const { id } = submitMcpProposal(ctx);
  const before = snapshot(ctx, id);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === target(ctx)) fs.writeFileSync(from, 'author\r\n' + lines.before);
    return rename(from, to);
  });
  assert.throws(() => hunk(ctx, before, line(2)), { status: 409 });
  assert.equal(read(ctx), 'author\r\n' + lines.before);
  assert.equal(getChangeset(id).proposalRevision, 0);
  assert.equal(snapshot(ctx, id).current, 'author\r\n' + lines.after);
});

test('an edited batch checks all proofs before installing changed, new and unopened proposals', () => {
  const twin = { ...lines, path: 'other.tex' };
  const ctx = task([lines, twin, bib]);
  const { id } = submitMcpProposal(ctx);
  const other = snapshot(ctx, id, twin);
  const partial = hunk(ctx, snapshot(ctx, id), line(2));
  assert.deepEqual(snapshot(ctx, id, twin), other);
  const expectedRevision = partial.changesets[0].proposalRevision;
  const first = { ...item(id), expectedRevision, ...partial, edits: [{ ...line(4), editedText: 'edited' }] };
  const second = { ...item(id, twin), expectedRevision, ...other, edits: [
    { ...line(4), editedText: 'final' }, { ...line(2), editedText: 'two\r\nlines\r\n' },
  ] };
  const add = { ...item(id, bib), expectedRevision };
  for (const changed of [{ reviewProof: first.reviewProof }, { revision: -1 }, { current: '' }, { expectedRevision: 0 },
    { edits: [{ ...line(3), editedText: 'invalid\r\n' }] }]) {
    assert.throws(() => batch(ctx, [first, add, { ...second, ...changed }]), { status: 409 });
  }
  for (const edits of [null, [null], [line(4)], [first.edits[0], first.edits[0]]])
    assert.throws(() => batch(ctx, [add, { ...first, edits }]), { status: 400 });
  assert.throws(() => batch(ctx, [first, first]), { status: 400 });
  assert.throws(() => batch(ctx, [first], 'revert'), { status: 400 });
  assert.equal(fs.existsSync(target(ctx, bib)), false);
  assert.equal(read(ctx), partial.base);
  assert.equal(read(ctx, twin), lines.before);
  const result = batch(ctx, [first, add, second]);
  assert.equal(result.proposalResults.every(r => r.status === 'accepted' && r.expectedRevision === expectedRevision), true);
  assert.deepEqual(result.changesets, []);
  assert.equal(read(ctx), 'a\r\nnew\r\nb\r\nedited');
  assert.equal(read(ctx, twin), 'a\r\ntwo\r\nlines\r\nb\r\nfinal');
  assert.equal(read(ctx, bib), bib.after);
  assert.equal(submitMcpProposal(ctx).status, 'accepted');
});

test('discarding all remaining hunks preserves earlier acceptances even with an unreadable target', () => {
  for (const discard of ['batch', 'changeset']) {
    const ctx = task([lines]);
    const { id } = submitMcpProposal(ctx);
    const partial = hunk(ctx, snapshot(ctx, id), line(4));
    const expectedRevision = partial.changesets[0].proposalRevision;
    fs.writeFileSync(target(ctx), Buffer.from([0, 255]));
    if (discard === 'batch') {
      const result = batch(ctx, [{ ...item(id), expectedRevision }], 'revert');
      assert.equal(result.proposalResults[0].status, 'reverted');
    } else revertChangeset(id, undefined, expectedRevision);
    assert.deepEqual(fs.readFileSync(target(ctx)), Buffer.from([0, 255]));
    assert.equal(mcpProposalStatus(ctx).status, 'accepted');
    assert.equal(getChangeset(id).files[0].applied, true);
    assert.equal(getFileDiff(id, main.path).after, partial.base);
  }
});

test('a database failure rolls back a partial write and all decisions in the subsequent batch', () => {
  const ctx = task([lines, bib]);
  const { id } = submitMcpProposal(ctx);
  const initial = snapshot(ctx, id);
  const db = getDb();
  db.exec("CREATE TEMP TRIGGER fail_partial BEFORE UPDATE OF proposal_revision ON changesets BEGIN SELECT RAISE(ABORT, 'partial failed'); END");
  try { assert.throws(() => hunk(ctx, initial, line(2)), /partial failed/); }
  finally { db.exec('DROP TRIGGER fail_partial'); }
  assert.deepEqual(snapshot(ctx, id), initial);
  assert.equal(read(ctx), lines.before);
  const first = hunk(ctx, initial, line(2));
  const expectedRevision = first.changesets[0].proposalRevision;
  const approved = [{ ...item(id), expectedRevision, ...first, edits: [{ ...line(4), editedText: 'edited' }] },
    { ...item(id, bib), expectedRevision }];
  db.exec("CREATE TEMP TRIGGER fail_batch BEFORE UPDATE OF status ON changeset_files WHEN NEW.file_path='refs/new.bib' BEGIN SELECT RAISE(ABORT, 'batch failed'); END");
  try { assert.throws(() => batch(ctx, approved), /batch failed/); }
  finally { db.exec('DROP TRIGGER fail_batch'); }
  assert.equal(snapshot(ctx, id).reviewProof, first.reviewProof);
  assert.equal(getChangeset(id).files[0].partiallyAccepted, true);
  assert.equal(read(ctx), first.base);
  assert.equal(fs.existsSync(path.dirname(target(ctx, bib))), false);
});

test('MCP submissions survive restart and cannot be applied, restored or replaced through draft recovery', () => {
  const ctx = task([main, bib]);
  assert.equal(mcpProposalStatus(ctx), null);
  const result = submitMcpProposal(ctx);
  const { id } = result;
  assert.deepEqual(result, { id, status: 'pending', files: [
    { path: main.path, status: 'pending' }, { path: bib.path, status: 'pending' },
  ] });
  resetDb();
  migratePendingReviews();
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 0, skippedCount: 0 });
  assert.deepEqual(mcpProposalStatus(ctx), result);
  assert.deepEqual(submitMcpProposal({ ...ctx, files: [bib, main] }), result);
  const [cs] = listChangesets(ctx.project.id);
  assert.equal(cs.externalAgent, 'CoreLatex MCP');
  assert.equal(cs.manualOnly, true);
  assert.equal(cs.applied, false);
  assert.equal(cs.files.every(f => f.applied === false), true);
  assert.equal(getReviewBase(ctx.project.id, main.path), null);
  for (const table of ['project_agent_tokens', 'external_proposals', 'chats', 'agent_drafts']) {
    assert.equal(getDb().prepare('SELECT COUNT(*) FROM ' + table).pluck().get(), 0);
  }
  const state = pendingChangesetState(id);
  assert.equal(state.cs.manual_only, 1);
  assert.throws(() => revisePendingChangeset({ id, projectId: ctx.project.id, chatId: null, files: [bib],
    fingerprint: state.fingerprint }), { status: 409 });
  for (const options of [{}, { allOrNothing: true }, { manual: true, filePath: main.path, expectedRevision: 0 }])
    assert.throws(() => applyChangeset(id, options), { status: 409 });
  assert.throws(() => restoreDeletedFile(id, main.path, 0), { status: 409 });
  assert.throws(() => acceptChangeset(id), { status: 409 });
  assert.throws(() => acceptChangeset(id, main.path, 0), { status: 409 });
  assert.equal(read(ctx), main.before);
  assert.equal(fs.existsSync(target(ctx, bib)), false);
  const diff = getFileDiff(id, main.path);
  assert.equal(diff.manualOnly, true);
  assert.ok(diff.reviewedContentHash);
  acceptChangeset(id, main.path, diff.proposalRevision, diff.reviewedContentHash);
  assert.equal(read(ctx), main.after);
  assert.equal(mcpProposalStatus(ctx).status, 'pending');
  revertChangeset(id, bib.path, 0);
  assert.equal(fs.existsSync(target(ctx, bib)), false);
  const settled = { id, status: 'accepted', files: [
    { path: main.path, status: 'accepted' }, { path: bib.path, status: 'reverted' },
  ] };
  assert.deepEqual(mcpProposalStatus(ctx), settled);
  assert.deepEqual(submitMcpProposal(ctx), settled);
  assert.deepEqual(listChangesets(ctx.project.id), []);
});

test('grant and project scope, idempotency and conflicting tasks are enforced atomically', () => {
  const ctx = task(), other = task();
  const first = submitMcpProposal(ctx);
  assert.equal(mcpProposalStatus({ ...ctx, grantId: other.grantId }), null);
  assert.equal(mcpProposalStatus({ ...ctx, project: other.project }), null);
  assert.equal(mcpProposalStatus({ ...ctx, taskId: 'other' }), null);
  assert.throws(() => submitMcpProposal({ ...ctx, project: other.project }), { status: 409 });
  assert.throws(() => submitMcpProposal({ ...ctx, files: [bib] }), { status: 409 });
  const second = { ...ctx, taskId: 'task-two' };
  assert.throws(() => submitMcpProposal({ ...second, files: [bib, main] }), { status: 409 });
  assert.equal(mcpProposalStatus(second), null);
  const { id } = submitMcpProposal({ ...second, files: [bib] });
  assert.notEqual(id, first.id);
  const result = batch(ctx, [item(first.id), item(id, bib)]);
  assert.deepEqual(result.changesets, []);
  assert.equal(read(ctx), main.after);
  assert.equal(read(ctx, bib), bib.after);
  assert.equal(mcpProposalStatus(second).status, 'accepted');
});

function continueTask(ctx, taskId) {
  const { reviewBase, changesetBuffer } = resumeMcpDraft(ctx.project, ctx.grantId);
  return { ...ctx, taskId, reviewBase, files: changesetBuffer };
}

test('a later task revises only pending files and an old proof stays stale even after returning to identical text', () => {
  const ctx = task([main, bib]);
  const { id } = submitMcpProposal(ctx);
  const original = snapshot(ctx, id);
  const untouched = snapshot(ctx, id, bib);
  const second = continueTask(ctx, 'second');
  second.files[0].after = 'Different\n';
  const receipt = submitMcpProposal(second);
  assert.deepEqual(receipt, { id, status: 'pending', files: [{ path: main.path, status: 'pending' }] });
  assert.deepEqual(submitMcpProposal(second), receipt);
  assert.equal(snapshot(ctx, id).current, 'Different\n');
  assert.deepEqual(snapshot(ctx, id, bib), untouched);
  assert.deepEqual(getChangeset(id).files.map(f => f.reviewRevision), [1, 0]);
  assert.equal(read(ctx), main.before);
  resetDb();
  const third = continueTask(ctx, 'third');
  third.files[0].after = main.after;
  assert.equal(submitMcpProposal(third).id, id);
  const latest = snapshot(ctx, id);
  assert.equal(latest.current, original.current);
  assert.equal(latest.revision, 2);
  assert.notEqual(latest.reviewProof, original.reviewProof);
  assert.throws(() => hunk(ctx, original, line(2)), { status: 409 });
  assert.throws(() => revertChangeset(id, main.path, 1), { status: 409 });
  hunk(ctx, latest, line(2));
  assert.equal(read(ctx), main.after);
  assert.equal(mcpProposalStatus(ctx).status, 'pending');
  for (const round of [second, third]) assert.equal(mcpProposalStatus(round).status, 'accepted');
  assert.equal(listChangesets(ctx.project.id).length, 1);
});

test('new rounds start after partial author decisions, and restoring the remaining original preserves accepted edits', () => {
  const ctx = task([lines]);
  const { id } = submitMcpProposal(ctx);
  const first = hunk(ctx, snapshot(ctx, id), { ...line(2), editedText: 'Author\r\n' });
  const next = continueTask(ctx, 'next');
  assert.equal(next.files[0].before, first.base);
  assert.equal(next.files[0].after, first.current);
  next.files[0].after = first.current.replace('suggestion', 'refined');
  submitMcpProposal(next);
  const revised = snapshot(ctx, id);
  assert.equal(revised.revision, first.revision + 1);
  assert.equal(revised.base, read(ctx));
  assert.equal(revised.current, 'a\r\nAuthor\r\nb\r\nrefined');
  assert.equal(getChangeset(id).files[0].partiallyAccepted, true);
  const restore = continueTask(ctx, 'restore');
  restore.files = [];
  assert.equal(submitMcpProposal(restore).status, 'accepted');
  assert.equal(read(ctx), first.base);
  assert.deepEqual(listChangesets(ctx.project.id), []);
  assert.equal(getFileDiff(id, main.path).before, lines.before);
  assert.equal(getFileDiff(id, main.path).after, first.base);
});

test('a stale continuation cannot overwrite a sibling task, a whole-file decision or a different grant', () => {
  const ctx = task([main, bib]);
  const { id } = submitMcpProposal(ctx);
  const other = continueTask({ ...ctx, grantId: 'other' }, 'other-task');
  assert.deepEqual(other.files, []);
  assert.throws(() => submitMcpProposal({ ...other, files: [main] }), { status: 409 });
  const one = continueTask(ctx, 'one'), two = continueTask(ctx, 'two');
  one.files[0].after = 'Winner';
  two.files[0].after = 'Stale';
  assert.throws(() => submitMcpProposal({ ...one, grantId: other.grantId }), { status: 403 });
  submitMcpProposal(one);
  assert.throws(() => verifyMcpFiles(ctx.project, two.files, two), { status: 409 });
  assert.throws(() => submitMcpProposal(two), { status: 409 });
  const three = continueTask(ctx, 'three');
  three.files[0].after = 'Obsolete';
  revertChangeset(id, bib.path, getChangeset(id).proposalRevision);
  assert.throws(() => submitMcpProposal(three), { status: 409 });
  assert.equal(mcpProposalStatus(two), null);
  assert.equal(mcpProposalStatus(three), null);
  assert.equal(snapshot(ctx, id).current, 'Winner');
  assert.equal(read(ctx), main.before);
  assert.deepEqual(continueTask(ctx, 'four').files.map(f => f.path), [main.path]);
});

test('a task revising text and adding another file commits atomically and reports both paths without broadening older receipts', () => {
  const ctx = task();
  const { id } = submitMcpProposal(ctx);
  const next = continueTask(ctx, 'mixed');
  next.files[0].after = 'Updated';
  next.files.push(bib);
  const db = getDb();
  db.exec("CREATE TEMP TRIGGER fail_round BEFORE INSERT ON changeset_file_revisions BEGIN SELECT RAISE(ABORT, 'fail receipt'); END");
  try { assert.throws(() => submitMcpProposal(next), /fail receipt/); }
  finally { db.exec('DROP TRIGGER fail_round'); }
  assert.equal(mcpProposalStatus(next), null);
  assert.equal(snapshot(ctx, id).current, main.after);
  assert.equal(listChangesets(ctx.project.id).length, 1);
  const result = submitMcpProposal(next);
  assert.deepEqual(result.files.map(f => f.path), [main.path, bib.path]);
  assert.deepEqual(mcpProposalStatus(ctx).files.map(f => f.path), [main.path]);
  const third = continueTask(ctx, 'both');
  assert.deepEqual(third.files.map(f => f.after), ['Updated', bib.after]);
  for (const file of third.files) file.after += '!';
  submitMcpProposal(third);
  const groups = listChangesets(ctx.project.id);
  assert.deepEqual(groups.map(cs => cs.id), [id]);
  assert.equal(result.id, id);
  batch(ctx, groups[0].files.map(({ filePath }) => ({ id, expectedRevision: groups[0].proposalRevision, filePath })));
  assert.equal(read(ctx), 'Updated!');
  assert.equal(read(ctx, bib), bib.after + '!');
  assert.equal(mcpProposalStatus(next).status, 'accepted');
  assert.equal(mcpProposalStatus(third).status, 'accepted');
});

test('continuation uses the review editor’s merged text after a rejected hunk and an independent author save', () => {
  const ctx = task([lines]);
  const { id } = submitMcpProposal(ctx);
  hunk(ctx, snapshot(ctx, id), { ...line(2), action: 'revert' });
  const saved = 'Author\r\n' + lines.before;
  fs.writeFileSync(target(ctx), saved);
  const next = continueTask(ctx, 'after-save');
  assert.equal(next.files[0].before, saved);
  assert.equal(next.files[0].after, snapshot(ctx, id).current);
  assert.equal(next.files[0].after, 'Author\r\na\r\nold\r\nb\r\nsuggestion');
  next.files[0].after = next.files[0].after.replace('suggestion', 'refined');
  submitMcpProposal(next);
  const latest = snapshot(ctx, id);
  assert.equal(read(ctx), saved);
  assert.equal(latest.revision, 2);
  hunk(ctx, latest, line(5));
  assert.equal(read(ctx), 'Author\r\na\r\nold\r\nb\r\nrefined');
});

test('non-overlapping author edits require a new diff, and a stale approval cannot commit any part of a batch', () => {
  const ctx = task([main, bib]);
  const { id } = submitMcpProposal(ctx);
  const initial = getFileDiff(id, main.path);
  fs.writeFileSync(target(ctx), 'Author\r\n' + main.before);
  assert.throws(() => batch(ctx, [item(id, bib), item(id)]), { status: 409 });
  assert.throws(() => acceptChangeset(id, main.path, 0, initial.reviewedContentHash), { status: 409 });
  assert.equal(fs.existsSync(target(ctx, bib)), false);
  assert.equal(mcpProposalStatus(ctx).files.every(f => f.status === 'pending'), true);
  const preview = getFileDiff(id, main.path);
  assert.equal(preview.before, read(ctx));
  assert.equal(preview.after, 'Author\r\n' + main.after);
  assert.notEqual(preview.reviewedContentHash, initial.reviewedContentHash);
  fs.appendFileSync(target(ctx), 'Final\r\n');
  assert.throws(() => acceptChangeset(id, main.path, 0, preview.reviewedContentHash), { status: 409 });
  assert.equal(read(ctx), 'Author\r\n' + main.before + 'Final\r\n');
  const current = getFileDiff(id, main.path);
  acceptChangeset(id, main.path, 0, current.reviewedContentHash);
  assert.equal(read(ctx), current.after);
  assert.equal(read(ctx), 'Author\r\n' + main.after + 'Final\r\n');
  batch(ctx, [item(id, bib)], 'revert');
  assert.equal(fs.existsSync(target(ctx, bib)), false);
  assert.equal(submitMcpProposal(ctx).status, 'accepted');
});

test('approvals cover the file identity, overlapping edits, and absent versus empty files', () => {
  const twin = { ...main, path: 'second.tex' };
  const ctx = task([main, twin, bib]);
  const { id } = submitMcpProposal(ctx);
  const original = getFileDiff(id, main.path);
  assert.throws(() => acceptChangeset(id, twin.path, 0, original.reviewedContentHash), { status: 409 });
  fs.writeFileSync(target(ctx), main.before.replace('原稿', '作者正在改'));
  const live = getFileDiff(id, main.path);
  assert.throws(() => batch(ctx, [item(id)]), { status: 409 });
  acceptChangeset(id, main.path, 0, live.reviewedContentHash);
  assert.equal(read(ctx), live.after);
  const missing = getFileDiff(id, bib.path);
  fs.mkdirSync(path.dirname(target(ctx, bib)));
  fs.writeFileSync(target(ctx, bib), '');
  assert.throws(() => acceptChangeset(id, bib.path, 0, missing.reviewedContentHash), { status: 409 });
  assert.throws(() => batch(ctx, [item(id, bib)]), { status: 409 });
  fs.writeFileSync(target(ctx, twin), Buffer.from([0, 255]));
  revertChangeset(id, twin.path, 0);
  batch(ctx, [item(id, bib)], 'revert');
  assert.equal(read(ctx, bib), '');
  assert.deepEqual(fs.readFileSync(target(ctx, twin)), Buffer.from([0, 255]));
});

test('forbidden files, stale baselines and failed provenance insertion never leave an orphan proposal', () => {
  const ctx = task();
  const submit = (...files) => submitMcpProposal({ ...ctx, files });
  for (const file of [
    { ...main, after: null }, { ...main, after: '\ud800' }, { ...main, after: '\0' },
    { ...main, encoding: 'base64' }, { ...bib, path: '_Workspace/a.tex' }, { ...bib, path: 'a/.git/b.tex' },
    { ...bib, path: 'a/../main.tex' }, { ...bib, path: 'image.svg' }, { ...bib, path: 'folder\\file.bib' },
  ]) assert.throws(() => submit(file), { status: 400 });
  assert.throws(() => submit(main, main), { status: 400 });
  assert.throws(() => submit(bib, { ...bib, path: 'refs/new.bib/part.tex' }), { status: 400 });
  assert.throws(() => submit({ ...main, after: main.before }), { status: 422 });
  assert.throws(() => submit({ ...main, after: 'x'.repeat(1024 * 1024 + 1) }), { status: 413 });
  assert.throws(() => submit({ ...main, before: null }), { status: 409 });
  assert.throws(() => submit(bib, { ...main, before: 'older' }), { status: 409 });
  assert.throws(() => submitMcpProposal({ ...ctx, user: { id: user.id + 1 } }), { status: 403 });
  const db = getDb();
  db.exec("CREATE TEMP TRIGGER refuse_mcp BEFORE INSERT ON changeset_file_revisions BEGIN SELECT RAISE(ABORT,'stop proposal'); END");
  try { assert.throws(() => submit(main), /stop proposal/); }
  finally { db.exec('DROP TRIGGER refuse_mcp'); }
  assert.equal(mcpProposalStatus(ctx), null);
  assert.deepEqual(listChangesets(ctx.project.id), []);
  assert.equal(read(ctx), main.before);
  assert.equal(fs.existsSync(target(ctx, bib)), false);
});

const oldBytes = Buffer.from([0, 255, 17]);
const newBytes = Buffer.from([137, 80, 78, 71, 0, 1]);
const figure = { path: '图/plot.png', before: oldBytes.toString('base64'), after: newBytes.toString('base64'), encoding: 'base64' };
const removed = { path: 'old.tex', before: 'old', after: null };
const added = { ...figure, path: 'figures/new.png', before: null };
const extended = { extended: true };
function fileApproval(id, file) {
  const info = getFileDiff(id, file.path);
  return { id, filePath: file.path, kind: info.fileReview, applied: info.applied,
    expectedRevision: info.proposalRevision, reviewedContentHash: info.reviewedContentHash,
    ...(info.fileReview === 'delete' ? { confirmDeletion: true } : { confirmFile: true }) };
}

test('built-in edit, write, attachment copy and deletion share one manual-only MCP proposal', async t => {
  const { executeTool } = await import('../src/services/agent/tools.js');
  const ctx = task([main, figure, removed]);
  const root = projectDir(ctx.project.id);
  const workspaceDir = path.join(root, '_workspace');
  fs.mkdirSync(workspaceDir);
  fs.writeFileSync(path.join(workspaceDir, 'plot.png'), newBytes);
  const tools = { project: ctx.project, user, projectDir: root, workspaceDir, reads: new Map(), changesetBuffer: [] };
  const run = async (name, input) => {
    const result = await executeTool(name, input, tools);
    assert.equal(result?.error, undefined);
    verifyMcpFiles(ctx.project, tools.changesetBuffer, extended);
  };
  await run('read_file', { path: main.path });
  await run('edit_file', { path: main.path, search: '原稿', replace: '修订' });
  await run('write_file', { path: 'custom.sty', content: 'style\n' });
  await run('copy_to_project', { workspacePath: 'plot.png', targetPath: figure.path });
  await run('copy_to_project', { workspacePath: 'plot.png', targetPath: added.path });
  await run('delete_file', { path: removed.path });
  const submission = { ...ctx, files: tools.changesetBuffer, ...extended };
  const { id } = submitMcpProposal(submission);
  const cs = getChangeset(id);
  assert.equal(cs.manualOnly, true);
  assert.deepEqual(cs.files.map(file => file.fileReview), [undefined, undefined, 'replace', 'add', 'delete']);
  assert.ok(cs.files.every(file => !file.applied && file.status === 'pending'));
  assert.throws(() => applyChangeset(id), { status: 409 });
  for (const file of [figure, added, removed]) {
    assert.throws(() => snapshot(ctx, id, file), { status: 409 });
    assert.throws(() => batch(ctx, [item(id, file)]), { status: 409 });
    assert.throws(() => acceptChangeset(id, file.path, 0, fileApproval(id, file).reviewedContentHash), { status: 409 });
  }
  assert.equal(read(ctx), main.before);
  assert.deepEqual(fs.readFileSync(target(ctx, figure)), oldBytes);
  assert.equal(read(ctx, removed), removed.before);
  assert.equal(fs.existsSync(target(ctx, added)), false);
  const stale = fileApproval(id, figure);
  const style = { path: 'custom.sty' };
  hunk(ctx, snapshot(ctx, id, style), { ...insert, editedText: 'author style' }, style);
  assert.equal(read(ctx, style), 'author style');
  assert.throws(() => acceptChangeset(id, figure.path, 0, stale.reviewedContentHash, false, true), { status: 409 });

  const request = await projectRequest(t, ctx);
  const replace = fileApproval(id, figure);
  const url = 'changesets/' + id;
  fs.writeFileSync(path.join(workspaceDir, 'plot.png'), 'later');
  const preview = await request(url + '/preview?' + new URLSearchParams({ file: figure.path, side: 'after',
    revision: replace.expectedRevision, hash: replace.reviewedContentHash }));
  assert.equal(preview.status, 200);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), newBytes);
  assert.equal((await request(url + '/accept', { ...replace, confirmFile: false })).status, 409);
  assert.equal((await request(url + '/accept', replace)).status, 200);
  assert.deepEqual(fs.readFileSync(target(ctx, figure)), newBytes);
  const deletion = fileApproval(id, removed);
  const proposal = { ...item(id), expectedRevision: deletion.expectedRevision, ...snapshot(ctx, id),
    edits: [{ ...line(2), editedText: '作者\r\n' }] };
  const body = { action: 'accept', files: [], fileReviews: [fileApproval(id, added), deletion], proposals: [proposal] };
  fs.writeFileSync(target(ctx, removed), 'manual');
  assert.equal((await request('review/resolve-batch', body)).status, 409);
  assert.equal(getFileDiff(id, removed.path).conflict, true);
  assert.equal(fs.existsSync(target(ctx, added)), false);
  assert.equal(read(ctx), main.before);
  fs.writeFileSync(target(ctx, removed), removed.before);
  assert.equal((await request('review/resolve-batch', body)).status, 200);
  assert.deepEqual(fs.readFileSync(target(ctx, added)), newBytes);
  assert.equal(read(ctx), main.before.replace('原稿', '作者'));
  assert.equal(fs.existsSync(target(ctx, removed)), false);
  assert.equal(submitMcpProposal(submission).status, 'accepted');
  assert.equal((await request(url + '/restore', deletion)).status, 200);
  assert.equal(read(ctx, removed), removed.before);
  assert.equal(mcpProposalStatus(ctx).files.at(-1).status, 'reverted');
});

test('extended files require explicit opt-in, canonical bytes, permitted targets and current baselines', () => {
  const ctx = task([main, figure, removed]);
  const verify = (...files) => verifyMcpFiles(ctx.project, files, extended);
  assert.doesNotThrow(() => verifyMcpFiles(ctx.project, []));
  assert.doesNotThrow(() => verify(main, figure, added, removed));
  assert.throws(() => submitMcpProposal({ ...ctx, files: [], ...extended }), { status: 400 });
  for (const file of [figure, removed, { ...bib, path: 'macros.sty' }]) {
    assert.throws(() => verifyMcpFiles(ctx.project, [file]), { status: 400 });
    assert.throws(() => submitMcpProposal({ ...ctx, files: [file], extended: 'true' }), { status: 400 });
  }
  for (const change of [{ encoding: 'hex' }, { after: '%%%' }, { before: null, after: null },
    { after: 'AQI' }, { path: '_workspace/private.png' }, { path: 'dir/_Workspace/secret.png' },
    { path: 'images/.hidden/plot.png' }, { path: 'a/../plot.png' }]) {
    assert.throws(() => verify({ ...figure, ...change }), { status: 400 });
  }
  assert.throws(() => verify({ ...figure, before: '' }), { status: 409 });
  assert.throws(() => verify({ ...figure, before: null }), { status: 409 });
  assert.throws(() => verify({ ...removed, path: 'missing.txt' }), { status: 409 });
  assert.throws(() => verify({ ...main, after: null }), { status: 403 });
  assert.throws(() => verify({ ...figure, path: main.path }), { status: 403 });
  assert.throws(() => verify({ ...added, after: 'A'.repeat(28 * 1024 * 1024) }), { status: 413 });
  assert.deepEqual(listChangesets(ctx.project.id), []);
});

test('MCP proposals reject hard links and parent symlinks both at submission and review', t => {
  const ctx = task([figure, removed]);
  const { id } = submitMcpProposal({ ...ctx, ...extended });
  const replace = fileApproval(id, figure), del = fileApproval(id, removed);
  const hard = { ...figure, path: 'alias.png' };
  const alias = path.join(projectDir(ctx.project.id), 'alias');
  try {
    fs.linkSync(target(ctx, figure), target(ctx, hard));
    fs.linkSync(target(ctx, removed), path.join(projectDir(ctx.project.id), 'copy.tex'));
    fs.symlinkSync(path.dirname(target(ctx, figure)), alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) return t.skip('Filesystem links are unavailable');
    throw error;
  }
  for (const file of [hard, { ...added, path: 'alias/new.png' }])
    assert.throws(() => verifyMcpFiles(ctx.project, [file], extended), { status: 403 });
  for (const file of [replace, del]) {
    assert.throws(() => resolveReviewFiles(ctx.project.id, { action: 'accept', files: [], fileReviews: [file] }), { status: 403 });
  }
  assert.deepEqual(fs.readFileSync(target(ctx, figure)), oldBytes);
  assert.equal(read(ctx, removed), removed.before);
});

test('MCP attachment and deletion decisions recheck quota, the live main file and exact bytes', async () => {
  const { storageUsedBytes } = await import('../src/quotas.js');
  const ctx = task([added, removed]);
  const quota = getDb().prepare('UPDATE users SET storage_quota_bytes=? WHERE id=?');
  const used = storageUsedBytes(user.id);
  quota.run(used + newBytes.length - Buffer.byteLength(removed.before), user.id);
  try {
    assert.throws(() => verifyMcpFiles(ctx.project, [added], extended), { status: 403 });
    const { id } = submitMcpProposal({ ...ctx, ...extended });
    const add = fileApproval(id, added), del = fileApproval(id, removed);
    const approve = (...fileReviews) => resolveReviewFiles(ctx.project.id, { action: 'accept', files: [], fileReviews });
    assert.throws(() => approve(add), { status: 403 });
    assert.throws(() => approve({ ...del, confirmDeletion: false }), { status: 409 });
    const mainFile = getDb().prepare('UPDATE projects SET main_file=? WHERE id=?');
    mainFile.run(removed.path, ctx.project.id);
    assert.throws(() => approve(add, del), { status: 403 });
    mainFile.run(main.path, ctx.project.id);
    assert.equal(read(ctx, removed), removed.before);
    assert.equal(fs.existsSync(target(ctx, added)), false);
    approve(add, del);
    assert.deepEqual(fs.readFileSync(target(ctx, added)), newBytes);
    assert.equal(fs.existsSync(target(ctx, removed)), false);
    assert.throws(() => restoreDeletedFile(id, removed.path, del.expectedRevision), { status: 403 });
  } finally { quota.run(-1, user.id); }
});
