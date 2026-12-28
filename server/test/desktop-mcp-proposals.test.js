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
const { submitMcpProposal, mcpProposalStatus } = await import('../src/services/desktopMcpProposals.js');
const { publishInterruptedDrafts } = await import('../src/services/agent/draftPersistence.js');
const {
  acceptChangeset, applyChangeset, getChangeset, getFileDiff, getReviewBase, listChangesets, migratePendingReviews,
  pendingChangesetState, resolveReviewFiles, restoreDeletedFile, revertChangeset, revisePendingChangeset,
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
    if (file.before !== null) fs.writeFileSync(path.join(dir, file.path), file.before);
  }
  return { project: { id }, user, grantId: 'grant-' + id, taskId: 'task-one', files };
}

const target = (ctx, file = main) => path.join(projectDir(ctx.project.id), file.path);
const read = (ctx, file) => fs.readFileSync(target(ctx, file), 'utf8');
const item = (id, file = main) => ({ id, filePath: file.path, expectedRevision: 0 });
const batch = (ctx, proposals, action = 'accept') => resolveReviewFiles(ctx.project.id, { action, files: [], proposals });

test('desktop merge routes restrict acceptance to the author window and never expose task identifiers', async t => {
  const { createApp } = await import('../src/index.js');
  const ctx = task([main, bib]);
  getDb().prepare("UPDATE projects SET public_id='mcp-routes' WHERE id=?").run(ctx.project.id);
  const { id } = submitMcpProposal(ctx);
  const app = createApp(session);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    app.locals.closeMcp?.();
    await new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port + '/api/projects/mcp-routes/';
  const cs = 'changesets/' + id;
  const request = (url, body, key = session.key) => fetch(root + url, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-CoreLatex-Window': key },
  });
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
  db.exec("CREATE TEMP TRIGGER refuse_mcp BEFORE INSERT ON desktop_mcp_proposals BEGIN SELECT RAISE(ABORT,'stop proposal'); END");
  try { assert.throws(() => submit(main), /stop proposal/); }
  finally { db.exec('DROP TRIGGER refuse_mcp'); }
  assert.equal(mcpProposalStatus(ctx), null);
  assert.deepEqual(listChangesets(ctx.project.id), []);
  assert.equal(read(ctx), main.before);
  assert.equal(fs.existsSync(target(ctx, bib)), false);
});
