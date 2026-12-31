import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-review-upgrade-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = data;
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { prepareDesktop } = await import('../src/desktop.js');
const { createChangeset, getReviewSnapshot, listChangesets, resolveReviewFiles } =
  await import('../src/services/agent/changesets.js');
const { openAgentDraft } = await import('../src/services/agent/draftPersistence.js');
const { publishRunChangeset } = await import('../src/services/agent/deliveryPipeline.js');
const { mcpProposalStatus, resumeMcpDraft } = await import('../src/services/desktopMcpProposals.js');
after(() => {
  resetDb();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 4 });
});

test('upgrade preserves existing approvals, task receipts and chat drafts across repeated startups', () => {
  const user = prepareDesktop();
  const db = getDb();
  const project = db.prepare("INSERT INTO projects(name,owner_id,public_id) VALUES ('Upgrade',?,'upgrade') RETURNING *").get(user.id);
  const dir = projectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  const main = { path: 'main.tex', before: 'kept\ntwo', after: 'kept\nsecond' };
  const refs = { path: 'refs.bib', before: null, after: 'entry' };
  fs.writeFileSync(path.join(dir, main.path), main.before);
  const chatId = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project.id, user.id).lastInsertRowid;
  const one = createChangeset({ projectId: project.id, files: [main] }).id;
  const two = createChangeset({ projectId: project.id, chatId, files: [refs] }).id;
  // Reproduce the last shipped schema in this test's private database.
  db.exec(`
    ALTER TABLE changesets DROP COLUMN manual_only;
    ALTER TABLE agent_drafts DROP COLUMN shared_review;
    DROP TABLE changeset_file_revisions;
    ALTER TABLE changeset_file_reviews RENAME TO desktop_mcp_file_reviews;
    CREATE TABLE desktop_mcp_proposals (
      changeset_id INTEGER PRIMARY KEY REFERENCES changesets(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL, task_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      manual_only INTEGER NOT NULL DEFAULT 1 CHECK(manual_only=1), UNIQUE(grant_id,task_id));
  `);
  db.prepare("INSERT INTO desktop_mcp_proposals VALUES(?,'grant','task','old-hash',1)").run(one);
  db.prepare('INSERT INTO desktop_mcp_file_reviews SELECT id,1,1,?,? FROM changeset_files WHERE changeset_id=?')
    .run('one\ntwo', main.after, one);
  db.prepare(`INSERT INTO agent_drafts(project_id,chat_id,user_id,version,published_version,changeset_id,files_json,requires_confirmation)
    VALUES(?,?,?,1,1,?,?,1)`).run(project.id, chatId, user.id, two, JSON.stringify([refs]));
  const task = { project, grantId: 'grant', taskId: 'task' };
  for (let i = 0; i < 2; i++) {
    resetDb();
    assert.equal(mcpProposalStatus(task).id, one);
    assert.deepEqual(getDb().pragma('foreign_key_check'), []);
    const pending = listChangesets(project.id);
    assert.deepEqual(pending.map(c => [c.id, c.manualOnly]), [[two, true], [one, true]]);
    assert.equal(pending[1].files[0].partiallyAccepted, true);
    assert.equal(getReviewSnapshot(project.id, main.path, one).revision, 1);
    assert.deepEqual(resumeMcpDraft(project, 'grant').changesetBuffer.map(f => f.after), [main.after, refs.after]);
  }
  const ctx = { db: getDb(), user, project, projectDir: dir, chatId, changesetBuffer: [] };
  const draft = openAgentDraft(ctx);
  assert.equal(draft.resumed, true);
  for (const file of ctx.changesetBuffer) file.after += '!';
  draft.checkpoint();
  const { updates } = publishRunChangeset({ draft, confirmBeforeApply: true });
  assert.deepEqual(updates.map(c => c.id), [one, two]);
  assert.equal(fs.readFileSync(path.join(dir, main.path), 'utf8'), main.before);
  assert.equal(fs.existsSync(path.join(dir, refs.path)), false);
  resolveReviewFiles(project.id, { action: 'revert', files: [],
    proposals: updates.map(c => ({ id: c.id, filePath: c.files[0].filePath, expectedRevision: c.proposalRevision })) });
  assert.equal(mcpProposalStatus(task).status, 'accepted');
  assert.equal(fs.readFileSync(path.join(dir, main.path), 'utf8'), main.before);
  assert.deepEqual(listChangesets(project.id), []);
});
