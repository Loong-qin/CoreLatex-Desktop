import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-review-refresh-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = data;
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { prepareDesktop } = await import('../src/desktop.js');
const { openAgentDraft, publishInterruptedDrafts } = await import('../src/services/agent/draftPersistence.js');
const { getPiTools } = await import('../src/services/agent/tools.js');
const { createExecutionRecovery } = await import('../src/services/agent/executionRecovery.js');
const { publishRunChangeset } = await import('../src/services/agent/deliveryPipeline.js');
const { acceptChangeset, getFileDiff, revertChangeset } = await import('../src/services/agent/changesets.js');
const { resumeMcpDraft, submitMcpProposal } = await import('../src/services/desktopMcpProposals.js');
after(() => {
  resetDb();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 4 });
});

const file = 'main.tex', saved = 'Title\nOriginal', first = 'Title\nFirst', latest = 'Title\nLatest';

function openChat({ existing = true } = {}) {
  const user = prepareDesktop(), db = getDb();
  const project = db.prepare(`INSERT INTO projects(name,owner_id,public_id,main_file)
    VALUES ('Refresh',?,lower(hex(randomblob(12))),?) RETURNING *`).get(user.id, file);
  const dir = projectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), saved);
  const grantId = 'grant-' + project.id;
  const submit = (taskId, after) => submitMcpProposal({ user, project, grantId, taskId,
    reviewBase: resumeMcpDraft(project, grantId).reviewBase, files: [{ path: file, before: saved, after }] }).id;
  const initial = existing ? submit('initial', first) : null;
  const chat = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?) RETURNING *').get(project.id, user.id);
  const ctx = { db, user, project, chatId: chat.id, projectDir: dir, currentFile: file, currentContent: saved,
    changesetBuffer: [], reads: new Map(), executionRecovery: createExecutionRecovery(), agentConfig: {} };
  const draft = openAgentDraft(ctx);
  const tools = getPiTools(ctx);
  const call = async (name, args = {}) =>
    (await tools.find(tool => tool.name === name).execute(name, { path: file, ...args })).content[0].text;
  const diskText = () => fs.readFileSync(path.join(dir, file), 'utf8');
  return { ctx, draft, call, submit, initial, diskText, grantId };
}

for (const action of ['submit', 'revise', 'accept', 'reject']) {
  test(`an active CoreAgent chat follows a review change before its first edit: ${action}`, async () => {
    const { draft, call, submit, initial, diskText } = openChat({ existing: action !== 'submit' });
    const confirmBeforeApply = draft.resumed;
    assert.equal(await call('read_file'), initial ? first : saved);

    const pending = action === 'submit' || action === 'revise';
    let id;
    if (pending) {
      id = submit('update', latest);
      if (initial) assert.equal(id, initial);
    } else {
      const diff = getFileDiff(initial, file);
      if (action === 'accept') acceptChangeset(initial, file, diff.proposalRevision, diff.reviewedContentHash);
      else revertChangeset(initial, file, diff.proposalRevision);
    }

    const disk = action === 'accept' ? first : saved;
    const effective = pending ? latest : disk;
    assert.equal(JSON.parse(await call('read_file', { view: 'project' })).text, disk);
    // The same title exists in every version. A stale read and a project-only
    // read must not grant edit coverage for the new effective document.
    const edit = () => call('edit_file', { search: 'Title', replace: 'Revised' });
    await assert.rejects(edit(), /read_file/);
    await call('read_file', { offset: 2 });
    await assert.rejects(edit(), /read_file/);
    assert.equal(await call('read_file'), effective);
    assert.equal(JSON.parse(await edit()).staged, true);
    const { changeset } = publishRunChangeset({ draft, confirmBeforeApply, ensureWriteAccess: () => true });
    if (pending) assert.equal(changeset.id, id);
    assert.equal(changeset.applied, false);
    const diff = getFileDiff(changeset.id, file);
    assert.equal(diff.before, disk);
    assert.equal(diff.after, effective.replace('Title', 'Revised'));
    assert.equal(diskText(), disk);
  });
}

test('a revision to one file keeps read coverage for unchanged siblings of the same proposal', async () => {
  const { ctx, draft, call, grantId, diskText } = openChat({ existing: false });
  const { user, project } = ctx;
  const sibling = 'notes.tex';
  fs.writeFileSync(path.join(ctx.projectDir, sibling), 'Notes');
  const submitPair = (taskId, notes) => submitMcpProposal({ user, project, grantId, taskId,
    reviewBase: resumeMcpDraft(project, grantId).reviewBase,
    files: [{ path: file, before: saved, after: first }, { path: sibling, before: 'Notes', after: notes }] }).id;
  const id = submitPair('pair', 'Notes A');
  assert.equal(await call('read_file'), first);
  assert.equal(await call('read_file', { path: sibling }), 'Notes A');
  assert.equal(submitPair('notes', 'Notes B'), id);
  await call('edit_file', { search: 'First', replace: 'Revised' });
  assert.equal(await call('read_file', { path: sibling }), 'Notes B');
  assert.equal(draft.publish().id, id);
  assert.equal(getFileDiff(id, file).after, 'Title\nRevised');
  assert.equal(getFileDiff(id, sibling).after, 'Notes B');
  assert.equal(diskText(), saved);
});

test('restoring an inherited edit to the original survives a concurrent change elsewhere', async () => {
  const { call, ctx, draft, submit, initial, diskText } = openChat();
  assert.equal(await call('read_file'), first);
  await call('edit_file', { search: 'First', replace: 'Original' });
  assert.equal(ctx.changesetBuffer.length, 0);
  assert.equal(submit('retitle', 'Retitled\nFirst'), initial);
  assert.equal(await call('read_file'), 'Retitled\nOriginal');
  assert.equal(draft.publish().id, initial);
  assert.equal(getFileDiff(initial, file).after, 'Retitled\nOriginal');
  assert.equal(diskText(), saved);
});

test('reading the manuscript does not reload unrelated staged attachment bytes', async t => {
  const { ctx, draft, call } = openChat();
  const image = path.join(ctx.projectDir, 'figure.png');
  const bytes = Buffer.alloc(1024 * 1024, 42);
  fs.writeFileSync(image, bytes);
  ctx.changesetBuffer.push({ path: 'figure.png', encoding: 'base64',
    before: bytes.toString('base64'), after: Buffer.from('new').toString('base64') });
  draft.checkpoint();
  const read = fs.readFileSync;
  let attachmentReads = 0;
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === image) attachmentReads++;
    return read(target, ...args);
  });
  assert.equal(await call('read_file'), first);
  assert.equal(JSON.parse(await call('read_file', { view: 'project' })).text, saved);
  assert.equal(attachmentReads, 0);
  fs.writeFileSync(image, 'author edit');
  assert.throws(() => draft.assertCurrent(), { code: 'DRAFT_DISK_CONFLICT' });
  assert.ok(attachmentReads > 0);
});

test('an independent MCP revision merges into the private checkpoint and survives restart', async () => {
  const { call, submit, initial, diskText } = openChat();
  assert.equal(await call('read_file'), first);
  await call('edit_file', { search: 'Title', replace: 'Revised' });
  assert.equal(submit('update', latest), initial);
  const merged = 'Revised\nLatest';
  assert.equal(await call('read_file'), merged);
  assert.equal(getFileDiff(initial, file).after, latest);

  resetDb();
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 1, skippedCount: 0 });
  assert.equal(getFileDiff(initial, file).after, merged);
  assert.equal(diskText(), saved);
});

test('overlapping revisions stop the run without losing the checkpoint or replacing the review', async () => {
  const { ctx, draft, call, submit, initial, diskText } = openChat();
  const blocks = [];
  ctx.onNoProgress = block => blocks.push(block);
  assert.equal(await call('read_file'), first);
  await call('edit_file', { search: 'First', replace: 'Private' });
  const checkpoint = () => ctx.db.prepare('SELECT files_json,version FROM agent_drafts WHERE id=?').get(draft.id);
  const local = checkpoint();
  assert.equal(JSON.parse(local.files_json)[0].after, 'Title\nPrivate');
  assert.equal(submit('update', latest), initial);
  await assert.rejects(call('read_file'));
  assert.equal(blocks[0]?.code, 'DRAFT_REVIEW_CONFLICT');
  assert.throws(() => draft.preserveCheckpoint(), { status: 409 });
  assert.deepEqual(checkpoint(), local);
  assert.equal(getFileDiff(initial, file).after, latest);
  assert.equal(diskText(), saved);
});
