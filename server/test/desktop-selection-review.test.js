import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-selection-review-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = data;
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { prepareDesktop } = await import('../src/desktop.js');
const { recoverTask, selectionTask } = await import('../src/services/agent/taskContext.js');
const { createChangeset, getReviewSnapshot, revertChangeset } = await import('../src/services/agent/changesets.js');
const { resumeMcpDraft, submitMcpProposal } = await import('../src/services/desktopMcpProposals.js');
after(() => {
  resetDb();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 });
});

const user = prepareDesktop();
const db = getDb();
function fixture() {
  const project = db.prepare(`INSERT INTO projects(name,owner_id,public_id)
    VALUES ('Selection',?,lower(hex(randomblob(12)))) RETURNING *`).get(user.id);
  const chatId = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project.id, user.id).lastInsertRowid;
  fs.mkdirSync(projectDir(project.id), { recursive: true });
  const filePath = file => path.join(projectDir(project.id), file);
  const grantId = 'grant-' + project.id;
  const submit = files => submitMcpProposal({ project, user, grantId, taskId: 'first', files });
  function save(task) {
    const id = db.prepare("INSERT INTO chat_messages(chat_id,role,content,task_context) VALUES(?,'user',?,?)")
      .run(chatId, task.display, JSON.stringify(task.context)).lastInsertRowid;
    return () => recoverTask(db, project.id, chatId, id);
  }
  return { project, grantId, filePath, submit, save, select: input => selectionTask(project.id, input) };
}

test('selection and retry use the same merged MCP text, preserving disk selections and exact offsets', () => {
  const p = fixture();
  const file = 'main.tex';
  const before = '标题\r\nOriginal\r\n结尾';
  const selectionText = '润色 🌱';
  const after = before.replace('Original', selectionText);
  fs.writeFileSync(p.filePath(file), before);
  const { id } = p.submit([{ path: file, before, after }]);
  const disk = '前言\r\n' + before;
  fs.writeFileSync(p.filePath(file), disk);
  const snapshot = getReviewSnapshot(p.project.id, file, id);
  const start = snapshot.current.indexOf(selectionText);
  const request = { action: 'optimize', file, start, end: start + selectionText.length, selectionText };
  const task = p.select(request);
  assert.equal(task.replyOnly, false);
  assert.equal(task.currentContent, '前言\r\n' + after);
  assert.deepEqual(task.manuscriptFocus, { line: 3, before: '前言\r\n标题\r\n', after: '\r\n结尾' });
  assert.ok(task.instruction.endsWith(selectionText));
  assert.equal(task.context.selectionText, undefined);
  assert.equal(p.select({ ...request, selectionText: 'Original', end: start + 8 }).currentContent, disk);
  assert.throws(() => p.select({ ...request, selectionText: '临时手改' }), { status: 409 });
  assert.throws(() => p.select({ ...request, selectionHash: 'invalid' }), { status: 409 });
  const retry = p.save(task);
  assert.equal(retry().instruction, task.instruction);
  assert.equal(retry().currentContent, snapshot.current);
  assert.deepEqual(getReviewSnapshot(p.project.id, file, id), snapshot);

  const draft = resumeMcpDraft(p.project, p.grantId);
  draft.changesetBuffer[0].after = '移位\r\n' + snapshot.current;
  submitMcpProposal({ ...p, user, taskId: 'revision', files: draft.changesetBuffer, reviewBase: draft.reviewBase });
  assert.throws(retry, { status: 409 });
  assert.throws(() => p.select(request), { status: 409 });
  assert.equal(fs.readFileSync(p.filePath(file), 'utf8'), disk);
});

test('a proposed new chapter is readable only with matching evidence in its project and only while pending', () => {
  const p = fixture(), other = fixture();
  const file = 'sections/new.tex', selectionText = 'New section';
  const request = { action: 'explain', file, start: 0, end: selectionText.length, selectionText };
  const files = [{ path: file, before: null, after: selectionText }];
  const { id } = p.submit(files);
  assert.throws(() => other.select({ ...request, proposalId: id }), { status: 404 });
  createChangeset({ projectId: other.project.id, files });
  assert.throws(() => other.select(request), { status: 404 });
  assert.throws(() => p.select({ ...request, selectionText: undefined }), { status: 404 });
  assert.throws(() => p.select({ ...request, end: request.end + 1 }), { status: 409 });
  const retry = p.save(p.select(request));
  assert.equal(retry().replyOnly, true);
  assert.equal(retry().currentContent, selectionText);
  revertChangeset(id, file);
  assert.throws(retry, { status: 404 });
  assert.equal(fs.existsSync(p.filePath(file)), false);
});
