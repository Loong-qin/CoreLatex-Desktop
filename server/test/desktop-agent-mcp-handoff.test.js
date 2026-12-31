import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssistantMessageEventStream, getApiProvider } from '@mariozechner/pi-ai';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-agent-mcp-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = data;
process.env.CORELATEX_RUNTIME_DIR ||= fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { prepareDesktop } = await import('../src/desktop.js');
const { runAgent } = await import('../src/services/agent/agentLoop.js');
const { getPiTools } = await import('../src/services/agent/tools.js');
const { openAgentDraft, publishInterruptedDrafts } = await import('../src/services/agent/draftPersistence.js');
const { acceptChangeset, getFileDiff, getReviewSnapshot, listChangesets, resolveReviewHunk } =
  await import('../src/services/agent/changesets.js');
const { mcpProposalStatus, resumeMcpDraft, submitMcpProposal } = await import('../src/services/desktopMcpProposals.js');
const { createMcpTaskSession } = await import('../src/services/desktopMcpTasks.js');
after(() => {
  resetDb();
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 4 });
});

const file = 'main.tex';
const original = String.raw`\documentclass{article}
\begin{document}
\def\reviewtext{Original}
\typeout{CHECK-\reviewtext}
\reviewtext
\end{document}`;
const external = original.replace('Original', 'MCP');
const refinement = { path: file, search: 'MCP', replace: 'MCP-CoreAgent' };
const refined = external.replace(refinement.search, refinement.replace);
const final = refined.replace('CoreAgent', 'CoreAgent-final');

function fixture() {
  const user = prepareDesktop();
  const db = getDb();
  const project = db.prepare(`INSERT INTO projects(name,owner_id,public_id,tex_version,compile_engine,main_file)
    VALUES ('Handoff',?,lower(hex(randomblob(12))),'system','pdflatex',?) RETURNING *`).get(user.id, file);
  const dir = projectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), original);
  const read = () => fs.readFileSync(path.join(dir, file), 'utf8');
  const grantId = 'grant-' + project.id;
  const newChat = () => db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?) RETURNING *').get(project.id, user.id);
  function pending(id, content, saved = original) {
    const proposals = listChangesets(project.id);
    assert.deepEqual(proposals.map(p => p.id), [id]);
    assert.equal(proposals[0].manualOnly, true);
    assert.deepEqual(proposals[0].files.map(f => [f.filePath, f.applied]), [[file, false]]);
    const diff = getFileDiff(id, file);
    assert.equal(diff.before, saved);
    assert.equal(diff.after, content);
    assert.equal(read(), saved);
    return diff;
  }
  return { user, project, grantId, dir, newChat, pending, read };
}

function openChat(f, { chat = f.newChat(), confirmBeforeApply = false, resumed = true } = {}) {
  const ctx = { db: getDb(), project: f.project, user: f.user, chatId: chat.id, projectDir: f.dir,
    changesetBuffer: [], reads: new Map(), agentConfig: { confirmBeforeApply },
    currentFile: file, currentContent: f.read() };
  const draft = openAgentDraft(ctx);
  assert.equal(draft.resumed, resumed);
  // The same adapter as runAgent checkpoints each edit before reporting success.
  const tools = getPiTools(ctx);
  const call = async (name, args) => (await tools.find(tool => tool.name === name).execute(name, args)).content[0].text;
  return { chat, draft, call };
}

test('CoreAgent → MCP → a new chat shares one inline review only after publication', async () => {
  const f = fixture();
  const first = openChat(f, { confirmBeforeApply: true, resumed: false });
  const initial = original.replace('Original', 'CoreAgent');
  assert.equal(await first.call('read_file', { path: file }), original);
  await first.call('edit_file', { path: file, search: 'Original', replace: 'CoreAgent' });
  assert.ok(first.draft.id);
  assert.deepEqual(listChangesets(f.project.id), []);
  const unpublished = resumeMcpDraft(f.project, f.grantId);
  assert.deepEqual(unpublished.changesetBuffer, []);
  assert.equal(unpublished.reviewBase.inherited.size, 0);
  assert.equal(f.read(), original);

  const { id } = first.draft.publish();
  const snapshot = () => getReviewSnapshot(f.project.id, file, id);
  const approveLine = review => resolveReviewHunk(f.project.id, file, { ...review,
    action: 'accept', baseFrom: 3, baseTo: 3, docFrom: 3, docTo: 3 });
  f.pending(id, initial);
  const firstReview = snapshot();
  assert.equal(firstReview.base, original);
  assert.equal(firstReview.current, initial);
  const { reviewBase, changesetBuffer } = resumeMcpDraft(f.project, f.grantId);
  assert.deepEqual(changesetBuffer.map(r => [r.path, r.before, r.after]), [[file, original, initial]]);
  changesetBuffer[0].after = initial.replace('CoreAgent', 'MCP-CoreAgent');
  const task = { ...f, taskId: 'continue', reviewBase, files: changesetBuffer };
  assert.equal(submitMcpProposal(task).id, id);
  const intermediate = f.pending(id, refined);
  assert.ok(intermediate.reviewedContentHash);
  const mcpReview = snapshot();
  assert.equal(mcpReview.current, refined);
  assert.throws(() => approveLine(firstReview), { status: 409 });

  const next = openChat(f);
  assert.notEqual(next.chat.id, first.chat.id);
  assert.equal(await next.call('read_file', { path: file }), refined);
  await next.call('edit_file', { path: file, search: 'CoreAgent', replace: 'CoreAgent-final' });
  assert.equal(resumeMcpDraft(f.project, f.grantId).changesetBuffer[0].after, refined);
  assert.equal(next.draft.publish().id, id);
  const latest = f.pending(id, final);
  assert.throws(() => approveLine(mcpReview), { status: 409 });
  assert.throws(() => acceptChangeset(id, file, latest.proposalRevision, intermediate.reviewedContentHash), { status: 409 });
  assert.equal(f.read(), original);
  approveLine(snapshot());
  assert.equal(f.read(), final);
  assert.deepEqual(listChangesets(f.project.id), []);
  assert.equal(mcpProposalStatus(task).status, 'accepted');
});

test('each side can add a chapter to the same review without expanding earlier MCP receipts', async () => {
  const f = fixture();
  const first = { ...f, taskId: 'initial', files: [{ path: file, before: original, after: external }] };
  const { id } = submitMcpProposal(first);
  const chapter = 'chapter.tex', details = 'details.tex';
  const main = external.replace('\\end{document}', '\\input{chapter}\n\\end{document}');
  const section = '\\section{Results}\n';
  const chat = openChat(f);
  assert.equal(await chat.call('read_file', { path: file }), external);
  await chat.call('write_file', { path: file, content: main });
  await chat.call('write_file', { path: chapter, content: section });
  assert.equal(chat.draft.publish().id, id);

  function pendingGroup(paths) {
    const groups = listChangesets(f.project.id);
    assert.deepEqual(groups.map(g => g.id), [id]);
    assert.equal(groups[0].manualOnly, true);
    assert.deepEqual(groups[0].files.map(r => [r.filePath, r.applied]), paths.map(p => [p, false]));
    assert.deepEqual(mcpProposalStatus(first), { id, status: 'pending', files: [{ path: file, status: 'pending' }] });
    assert.equal(f.read(), original);
    for (const p of paths.slice(1)) assert.equal(fs.existsSync(path.join(f.dir, p)), false);
  }
  pendingGroup([file, chapter]);
  const { reviewBase, changesetBuffer } = resumeMcpDraft(f.project, f.grantId);
  assert.deepEqual(changesetBuffer.map(r => [r.path, r.before, r.after]), [[file, original, main], [chapter, null, section]]);
  const expanded = section + '\\input{details}\n';
  changesetBuffer[1].after = expanded;
  changesetBuffer.push({ path: details, before: null, after: 'Draft results.' });
  const second = { ...f, taskId: 'expand', reviewBase, files: changesetBuffer };
  const receipt = submitMcpProposal(second);
  assert.equal(receipt.id, id);
  assert.deepEqual(receipt.files.map(r => r.path), [chapter, details]);
  pendingGroup([file, chapter, details]);

  const next = openChat(f);
  assert.equal(await next.call('read_file', { path: chapter }), expanded);
  assert.equal(await next.call('read_file', { path: details }), 'Draft results.');
  await next.call('edit_file', { path: details, search: 'Draft', replace: 'Final' });
  assert.equal(next.draft.publish().id, id);
  pendingGroup([file, chapter, details]);
  assert.equal(getReviewSnapshot(f.project.id, details, id).current, 'Final results.');
  for (const p of [file, chapter, details]) {
    const diff = getFileDiff(id, p);
    acceptChangeset(id, p, diff.proposalRevision, diff.reviewedContentHash);
    assert.equal(mcpProposalStatus(first).status, 'accepted');
    assert.equal(mcpProposalStatus(second).status, p === details ? 'accepted' : 'pending');
  }
  assert.equal(f.read(), main);
  assert.equal(fs.readFileSync(path.join(f.dir, chapter), 'utf8'), expanded);
  assert.equal(fs.readFileSync(path.join(f.dir, details), 'utf8'), 'Final results.');
  assert.deepEqual(listChangesets(f.project.id), []);
});

test('undoing only this round closes the checkpoint without invalidating an open review', async () => {
  const f = fixture();
  const { id } = submitMcpProposal({ ...f, taskId: 'original', files: [{ path: file, before: original, after: external }] });
  const snapshot = getReviewSnapshot(f.project.id, file, id);
  const { draft, call } = openChat(f);
  await call('read_file', { path: file });
  await call('edit_file', refinement);
  await call('edit_file', { path: file, search: refinement.replace, replace: refinement.search });
  assert.equal(draft.version, 2);
  assert.equal(draft.publish().changed, false);
  assert.equal(draft.preserveCheckpoint().changed, false);
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 0, skippedCount: 0 });
  assert.deepEqual(getReviewSnapshot(f.project.id, file, id), snapshot);
  f.pending(id, external);
});

test('a CoreAgent checkpoint survives restart on its MCP proposal and invalidates an older MCP task', async () => {
  const f = fixture();
  const first = { ...f, taskId: 'original', files: [{ path: file, before: original, after: external }] };
  const { id } = submitMcpProposal(first);
  const stale = resumeMcpDraft(f.project, f.grantId);
  const { call } = openChat(f);
  const document = async () => JSON.parse(await call('get_document_context', {})).content;
  assert.equal(await document(), external);
  assert.equal(await call('read_file', { path: file }), external);
  assert.equal(JSON.parse(await call('read_file', { path: file, view: 'project' })).text, original);
  assert.equal(JSON.parse(await call('edit_file', refinement)).staged, true);
  assert.equal(await document(), refined);
  assert.equal(f.read(), original);

  resetDb();
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 1, skippedCount: 0 });
  f.pending(id, refined);
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 0, skippedCount: 0 });
  stale.changesetBuffer[0].after = external.replace('MCP', 'Stale');
  assert.throws(() => submitMcpProposal({ ...f, taskId: 'stale', reviewBase: stale.reviewBase,
    files: stale.changesetBuffer }), { status: 409 });
  assert.equal(resumeMcpDraft(f.project, f.grantId).changesetBuffer[0].after, refined);
  assert.equal(mcpProposalStatus(first).status, 'pending');
  f.pending(id, refined);
});

function partiallyAccepted(f) {
  const accepted = original.replace('{article}', '[11pt]{article}');
  const proposal = accepted.replace('Original', 'MCP');
  const task = { ...f, taskId: 'initial', files: [{ path: file, before: original, after: proposal }] };
  const { id } = submitMcpProposal(task);
  resolveReviewHunk(f.project.id, file, { ...getReviewSnapshot(f.project.id, file, id),
    action: 'accept', baseFrom: 1, baseTo: 1, docFrom: 1, docTo: 1 });
  f.pending(id, proposal, accepted);
  return { task, id, proposal, accepted };
}

test('restart publishes an empty CoreAgent checkpoint once and retains the previously accepted hunk', async () => {
  const f = fixture();
  const { task, id, proposal, accepted } = partiallyAccepted(f);
  const { chat, draft, call } = openChat(f);
  assert.equal(await call('read_file', { path: file }), proposal);
  const restored = JSON.parse(await call('edit_file', { path: file, search: 'MCP', replace: 'Original' }));
  assert.equal(restored.staged, false);
  const checkpoint = getDb().prepare("SELECT files_json FROM agent_drafts WHERE id=? AND state='active'").get(draft.id);
  assert.deepEqual(JSON.parse(checkpoint.files_json), []);
  f.pending(id, proposal, accepted);

  resetDb();
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 1, skippedCount: 0 });
  assert.deepEqual(listChangesets(f.project.id), []);
  assert.equal(f.read(), accepted);
  assert.equal(mcpProposalStatus(task).status, 'accepted');
  const history = getFileDiff(id, file);
  assert.equal(history.before, original);
  assert.equal(history.after, accepted);
  resetDb();
  assert.deepEqual(publishInterruptedDrafts(getDb()), { publishedCount: 0, skippedCount: 0 });
  assert.deepEqual(resumeMcpDraft(f.project, f.grantId).changesetBuffer, []);
  const reopened = openChat(f, { chat, resumed: false });
  assert.equal(await reopened.call('read_file', { path: file }), accepted);
  assert.deepEqual(listChangesets(f.project.id), []);
});

test('after partial acceptance a concurrent MCP revision preserves the private CoreAgent checkpoint', async () => {
  const f = fixture();
  const { id, proposal, accepted } = partiallyAccepted(f);

  const { chat, draft, call } = openChat(f);
  assert.equal(await call('read_file', { path: file }), proposal);
  await call('edit_file', refinement);
  const privateText = proposal.replace(refinement.search, refinement.replace);
  const { reviewBase, changesetBuffer } = resumeMcpDraft(f.project, f.grantId);
  assert.equal(changesetBuffer[0].before, accepted);
  assert.equal(changesetBuffer[0].after, proposal);
  const concurrent = proposal.replace('MCP', 'Concurrent');
  changesetBuffer[0].after = concurrent;
  assert.equal(submitMcpProposal({ ...f, taskId: 'parallel', reviewBase, files: changesetBuffer }).id, id);
  assert.throws(() => draft.preserveCheckpoint(), { status: 409 });
  f.pending(id, concurrent, accepted);

  const fresh = openChat(f, { chat });
  assert.deepEqual(fresh.draft.recoveries.map(r => r.id), [draft.id]);
  const kept = getDb().prepare("SELECT files_json FROM agent_drafts WHERE id=? AND state='conflicted'").get(draft.id);
  assert.equal(JSON.parse(kept.files_json)[0].after, privateText);
  assert.equal(await fresh.call('read_file', { path: file }), concurrent);
  await fresh.call('edit_file', { path: file, search: 'Concurrent', replace: 'Latest' });
  assert.equal(fresh.draft.publish().id, id);
  const latest = concurrent.replace('Concurrent', 'Latest');
  const diff = f.pending(id, latest, accepted);
  assert.equal(listChangesets(f.project.id)[0].files[0].partiallyAccepted, true);
  acceptChangeset(id, file, diff.proposalRevision, diff.reviewedContentHash);
  assert.equal(f.read(), latest);
  assert.equal(getFileDiff(id, file).before, original);
});

const native = process.platform === 'win32' && ['CoreLatex.Isolate.exe', 'tex/bin/windows/pdflatex.exe',
  'poppler/Library/bin/pdfinfo.exe', 'poppler/Library/bin/pdftoppm.exe']
  .every(name => fs.existsSync(path.join(process.env.CORELATEX_RUNTIME_DIR, name)));

// Only the model is simulated. A callback can publish a real concurrent review
// after the preceding tool result, before the next call reaches the tool gate.
async function runScriptedChat(t, f, steps, answer = '请审阅新措辞。') {
  const chat = f.newChat(), events = [], results = [];
  const controller = new AbortController();
  let turn = 0, initialContext, finalTools;
  t.mock.method(getApiProvider('openai-completions'), 'streamSimple', (_model, context) => {
    initialContext ??= JSON.stringify(context.messages);
    const last = context.messages.findLast(m => m.role === 'toolResult');
    if (last) results.push(last.content[0].text);
    const action = steps[turn++];
    // One request per step and exactly one final answer, even if the agent
    // mistakenly asks the model to retry a stale read or run another check.
    if (turn > steps.length + 1) controller.abort(new Error('Unexpected extra model request'));
    const step = typeof action === 'function' ? action() : action;
    if (!step) finalTools = context.tools?.length ?? 0;
    const stopReason = step ? 'toolUse' : 'stop';
    const content = step ? [{ type: 'toolCall', id: 'call-' + turn, name: step[0], arguments: step[1] }]
      : [{ type: 'text', text: answer }];
    const stream = new AssistantMessageEventStream();
    stream.push({ type: 'done', reason: stopReason, message: { role: 'assistant', stopReason, content } });
    return stream;
  });
  const result = await runAgent({ user: f.user, project: f.project, chat, currentFile: file, currentContent: original,
    messages: [{ role: 'user', content: '请继续润色正文。' }], emit: e => events.push(e),
    signal: AbortSignal.any([t.signal, controller.signal]),
    modelConfig: { provider: 'openai', model: 'fixture', apiKey: 'fixture-key', vision: true, contextLength: 128000 } });
  assert.equal(turn, steps.length + 1, JSON.stringify(events.slice(-5)).slice(-1800));
  return { chat, result, events, results, initialContext, finalTools };
}

function submitText(f, taskId, after) {
  const { reviewBase } = resumeMcpDraft(f.project, f.grantId);
  return submitMcpProposal({ ...f, taskId, reviewBase, files: [{ path: file, before: original, after }] }).id;
}

test('a running CoreAgent chat rereads a new MCP review and its revision before editing and compiling',
  { skip: !native, timeout: 180_000 }, async t => {
    const f = fixture();
    let id, revisedId;
    const { result, results, events } = await runScriptedChat(t, f, [
      ['read_file', { path: file }],
      () => {
        id = submitText(f, 'initial', external);
        return ['read_file', { path: file }];
      },
      () => {
        revisedId = submitText(f, 'revision', external.replace('MCP', 'MCP-latest'));
        return ['read_file', { path: file, view: 'project' }];
      },
      ['read_file', { path: file }],
      ['edit_file', { path: file, search: 'MCP-latest', replace: 'MCP-latest-CoreAgent' }],
      ['compile_and_preview', {}],
    ]);
    assert.equal(revisedId, id);
    assert.equal(results[0], original);
    assert.equal(results[1], external);
    assert.equal(JSON.parse(results[2]).text, original);
    assert.equal(results[3], external.replace('MCP', 'MCP-latest'));
    assert.equal(JSON.parse(results[4]).staged, true);
    assert.equal(result.status, 'completed', JSON.stringify(events.slice(-5)).slice(-1800));
    assert.equal(result.changeset.id, id);
    assert.equal(result.changeset.applied, false);
    assert.match(fs.readFileSync(path.join(f.dir, '.preview', '.build', 'main.log'), 'utf8'), /^CHECK-MCP-latest-CoreAgent$/m);
    f.pending(id, external.replace('MCP', 'MCP-latest-CoreAgent'));
  });

test('an overlapping MCP submission stops repeated reads and preserves only the private chat checkpoint',
  { timeout: 15_000 }, async t => {
    const f = fixture();
    const answer = '修改与新稿冲突，无法自动合并。本轮仅保留了会话检查点，请在本会话继续核对。';
    let id;
    const { chat, result, events, finalTools } = await runScriptedChat(t, f, [
      ['read_file', { path: file }],
      ['edit_file', { path: file, search: 'Original', replace: 'Private' }],
      () => {
        id = submitText(f, 'overlap', external);
        return ['read_file', { path: file, view: 'project' }];
      },
    ], answer);
    assert.equal(result.status, 'failed');
    assert.equal(result.changeset, null);
    assert.equal(finalTools, 0, 'the model must receive a tool-free handoff after the first conflict');
    assert.deepEqual(events.filter(e => e.type === 'tool' && e.status !== 'start').map(e => [e.name, e.status]),
      [['read_file', 'end'], ['edit_file', 'end'], ['read_file', 'error']]);
    assert.equal(events.filter(e => e.type === 'activity' && e.code === 'DRAFT_REVIEW_CONFLICT').length, 1);
    assert.equal(events.some(e => e.type === 'changeset'), false);
    const db = getDb();
    const message = db.prepare('SELECT content FROM chat_messages WHERE id=?').get(result.messageId);
    assert.equal(message.content, answer, 'finalization must not claim the private draft was applied or submitted for review');
    const checkpoint = db.prepare('SELECT files_json,version,published_version FROM agent_drafts WHERE chat_id=?').get(chat.id);
    assert.ok(checkpoint.version > checkpoint.published_version);
    assert.equal(JSON.parse(checkpoint.files_json)[0].after, original.replace('Original', 'Private'));
    f.pending(id, external);
  });

test('MCP → a fresh CoreAgent chat → MCP compiles one cumulative manuscript and only accepts its latest review',
  { skip: !native, timeout: 180_000 }, async t => {
    const f = fixture();
    const { user, project, grantId } = f;
    const session = createMcpTaskSession({ user, grantId, mode: 'repair', scope: 'follow', extended: true,
      locks: new Map(), select: () => project, current: () => project, currentFile: () => file, notify() {} },
    new AbortController().signal);
    t.after(() => session.dispose());
    const call = async (name, args = {}) => (await session.call(name, args)).result;
    const log = () => fs.readFileSync(path.join(f.dir, '.preview', '.build', 'main.log'), 'utf8');
    async function mcpRound(before, search, replace) {
      await call('connect_task', { intent: 'repair', goal: 'Refine the wording.' });
      assert.equal((await call('read_file', { path: file })).content, before);
      assert.equal((await call('read_file', { path: file, view: 'project' })).content, original);
      await call('edit_file', { path: file, search, replace });
      const preview = await call('compile_and_preview');
      assert.equal(preview.status, 'succeeded', JSON.stringify(preview).slice(0, 600));
      return call('finish_task', { summary: 'Wording proposal' });
    }
    const first = await mcpRound(original, 'Original', 'MCP');
    const { id } = first.proposal;
    const initial = f.pending(id, external);

    const steps = [['read_file', { path: file }], ['read_file', { path: file, view: 'project' }],
      ['edit_file', refinement], ['compile_and_preview', {}]];
    const { result, events, results, initialContext } = await runScriptedChat(t, f, steps);
    assert.match(initialContext, /reviewtext\{MCP\}/);
    assert.doesNotMatch(initialContext, /reviewtext\{Original\}/);
    assert.equal(results[0], external);
    assert.equal(JSON.parse(results[1]).text, original);
    assert.equal(result.status, 'completed', JSON.stringify(events.slice(-5)).slice(-1800));
    assert.equal(result.changeset.id, id);
    assert.equal(result.changeset.applied, false);
    assert.match(log(), /^CHECK-MCP-CoreAgent$/m);
    const intermediate = f.pending(id, refined);
    const approve = diff => acceptChangeset(id, file, diff.proposalRevision, diff.reviewedContentHash);
    assert.throws(() => approve(initial), { status: 409 });

    const last = await mcpRound(refined, 'CoreAgent', 'CoreAgent-final');
    assert.equal(last.proposal.id, id);
    assert.match(log(), /^CHECK-MCP-CoreAgent-final$/m);
    const latest = f.pending(id, final);
    assert.throws(() => approve(intermediate), { status: 409 });
    assert.equal(f.read(), original);
    approve(latest);
    assert.equal(f.read(), final);
    assert.deepEqual(listChangesets(project.id), []);
    for (const { taskId } of [first, last]) assert.equal((await call('task_status', { taskId })).state, 'accepted');
  });
