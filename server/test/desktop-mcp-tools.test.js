import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-mcp-tools-'));
process.env.CORELATEX_DESKTOP = '1';
process.env.CORELATEX_DATA_DIR = dir;
process.env.CORELATEX_RUNTIME_DIR ||= fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const { projectDir } = await import('../src/config.js');
const { getDb, resetDb } = await import('../src/db.js');
const { desktopSession } = await import('../src/desktop.js');
const { createMcpTaskSession } = await import('../src/services/desktopMcpTasks.js');
const { openAgentDraft } = await import('../src/services/agent/draftPersistence.js');
const { getToolDefinitions } = await import('../src/services/agent/tools.js');
const { getReviewSnapshot, resolveReviewHunk, getChangeset, revertChangeset } = await import('../src/services/agent/changesets.js');
const { createProjectMemory, updateProjectMemory } = await import('../src/services/agent/projectMemory.js');
const { createStylePreset, getActiveStylePresets, setActiveStylePreset } = await import('../src/services/stylePresets.js');
const { createSkill, deleteSkill } = await import('../src/services/agent/skills.js');
const { tools } = await import('../mcp/corelatex-mcp.mjs');
const { user } = desktopSession();
const db = getDb();
const file = 'main.tex';
const manuscript = ['\\documentclass{article}', '\\begin{document}', 'Alpha', 'Middle', 'Beta', '\\end{document}'].join('\n');
after(() => { resetDb(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });

async function fixture(t, { extended = true, manageProjects = false, config = {}, intent = 'repair', contextPaging = true } = {}) {
  db.prepare('UPDATE settings SET agent_config=? WHERE user_id=?').run(JSON.stringify(config), user.id);
  const id = db.prepare("INSERT INTO projects(name,owner_id,public_id,tex_version) VALUES('Draft',?,lower(hex(randomblob(12))),'system')").run(user.id).lastInsertRowid;
  const project = db.prepare('SELECT * FROM projects WHERE id=?').get(id);
  const root = projectDir(id);
  fs.mkdirSync(path.join(root, '_workspace'), { recursive: true });
  fs.writeFileSync(path.join(root, file), manuscript);
  const grant = { user, mode: 'repair', scope: 'follow', grantId: 'grant' + id, extended, manageProjects, locks: new Map(), current: () => project, select: () => project,
    currentFile: () => file, notify() {}, reportProgress() { return { ok: true }; } };
  const session = createMcpTaskSession(grant, new AbortController().signal);
  t.after(() => session.dispose());
  const call = async (name, args = {}) => (await session.call(name, args, { contextPaging })).result;
  const info = await call('connect_task', { intent, goal: 'Verify the selected changes.' });
  return { call, info, root, id, session, grant };
}

function submitCoreAgent({ grant, root }, after) {
  const project = grant.current();
  const { lastInsertRowid: chatId } = db.prepare('INSERT INTO chats(project_id,user_id) VALUES(?,?)').run(project.id, user.id);
  const ctx = { db, user, project, projectDir: root, chatId, agentConfig: { confirmBeforeApply: true }, changesetBuffer: [] };
  const draft = openAgentDraft(ctx);
  ctx.changesetBuffer.push({ path: file, before: manuscript, after });
  draft.checkpoint();
  return draft.publish().id;
}

for (const extended of [false, true]) {
  test(`an open MCP task follows CoreAgent changes and author decisions (extended=${extended})`, async t => {
    const { grant, root, call } = await fixture(t, { extended });
    const read = () => call('read_file', { path: file });
    const edit = version => call('edit_draft', { path: file, version, search: 'Beta', replace: 'Local' });
    const prior = await read();
    const submitted = manuscript.replace('Alpha', 'Submitted');
    const id = submitCoreAgent({ grant, root }, submitted);
    await assert.rejects(edit(prior.version), { code: 'STALE_VERSION' });
    const current = await read();
    assert.equal(current.content, submitted);
    if (extended) assert.equal((await call('read_file', { path: file, view: 'project' })).content, manuscript);
    await edit(current.version);
    revertChangeset(id, file, getChangeset(id).proposalRevision);
    assert.equal((await read()).content, manuscript.replace('Beta', 'Local'));
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), manuscript);
    await assert.rejects(call('finish_task', { summary: '检查新稿' }), { code: 'COMPILE_REQUIRED' });
  });

  test(`a conflicting MCP draft stays readable and resumes after the competing change is withdrawn (extended=${extended})`, async t => {
    const { grant, root, call } = await fixture(t, { extended });
    const read = () => call('read_file', { path: file });
    const { version } = await read();
    await call('edit_draft', { path: file, version, search: 'Alpha', replace: 'Private' });
    const submitted = manuscript.replace('Alpha', 'Submitted');
    const id = submitCoreAgent({ grant, root }, submitted);
    const draft = await read();
    assert.equal(draft.content, manuscript.replace('Alpha', 'Private'));
    assert.deepEqual(draft.reviewConflict.paths, [file]);
    assert.equal((await call('get_task_context')).reviewConflict.code, 'DRAFT_REVIEW_CONFLICT');
    await assert.rejects(call('finish_task', { summary: '检查冲突' }), { code: 'DRAFT_REVIEW_CONFLICT' });
    assert.equal(getReviewSnapshot(grant.current().id, file, id).current, submitted);
    revertChangeset(id, file, getChangeset(id).proposalRevision);
    const resumed = await read();
    assert.equal(resumed.content, draft.content);
    assert.equal(resumed.reviewConflict, undefined);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), manuscript);
  });
}

test('partial approval during a task preserves the accepted hunk and locally revised pending hunk', async t => {
  const { grant, root, call } = await fixture(t);
  const approved = manuscript.replace('Alpha', 'Accepted');
  const submitted = approved.replace('Beta', 'Pending');
  const id = submitCoreAgent({ grant, root }, submitted);
  const read = () => call('read_file', { path: file });
  const { version } = await read();
  await call('edit_draft', { path: file, version, search: 'Pending', replace: 'Local' });
  const project = grant.current();
  resolveReviewHunk(project.id, file, { ...getReviewSnapshot(project.id, file, id),
    action: 'accept', baseFrom: 3, baseTo: 3, docFrom: 3, docTo: 3 });
  assert.equal((await read()).content, approved.replace('Beta', 'Local'));
  assert.equal((await call('read_file', { path: file, view: 'project' })).content, approved);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), approved);
  assert.equal(getReviewSnapshot(project.id, file, id).current, submitted);
});

test('each desktop tool has a matching schema and is reachable under matching permissions', async t => {
  const { info } = await fixture(t, { manageProjects: true, config: { collaborationTier: 'full', allowRunScripts: true } });
  for (const { function: fn } of getToolDefinitions()) {
    const plugin = tools.find(tool => tool.name === fn.name);
    assert.ok(plugin, fn.name);
    for (const key of Object.keys(fn.parameters.properties)) assert.ok(plugin.inputSchema.properties[key], fn.name + '.' + key);
  }
  assert.deepEqual(new Set(info.permissions.tools), new Set(tools.map(tool => tool.name)));
  assert.equal(info.permissions.tools.length, 49);
  assert.ok(info.permissions.filePaging);
  assert.deepEqual(info.permissions.assetFormats, ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp']);
  assert.equal(info.permissions.tools.includes('install_font'), false);
  assert.ok(info.rules.some(line => line.includes('pages=all')));
  assert.match(info.rules.join('\n'), /省略 pages 只编译/);
  assert.match(info.rules.join('\n'), /正文默认避免图表独占整页/);
  assert.match(info.rules.join('\n'), /按图号重新定位/);
});

test('the pipe respects older grants, intent and live script/network settings', async t => {
  const basic = await fixture(t, { extended: false });
  for (const name of ['get_editor_context', 'inspect_file', 'edit_selection'])
    await assert.rejects(basic.call(name), { code: 'EXTENDED_REQUIRED' });
  await assert.rejects(basic.call('list_files', { limit: 1 }), { code: 'EXTENDED_REQUIRED' });
  await assert.rejects(basic.call('read_workspace'), { code: 'EXTENDED_REQUIRED' });
  await assert.rejects(basic.call('read_file', { path: file, view: 'project' }), { code: 'EXTENDED_REQUIRED' });
  const { call } = await fixture(t, { config: { allowWebAccess: false, confirmBeforeApply: true, allowRunScripts: true } });
  for (const name of ['web_fetch', 'run_in_workspace', 'run_skill_script', 'run_agent_graph'])
    await assert.rejects(call(name), { code: 'TOOL_DISABLED' });
  await assert.rejects(call('approve'), { code: 'UNKNOWN_TOOL' });
  await assert.rejects(call('write_file', { path: file, content: 'abc', apply: true }), { code: 'INVALID_ARGUMENTS' });
  const read = await fixture(t, { intent: 'read' });
  for (const name of ['write_file', 'save_project_memory', 'install_tex_runtime', 'install_python_packages', 'delete_file', 'copy_to_project', 'edit_selection'])
    await assert.rejects(read.call(name), { code: 'READ_ONLY' });
});

test('only the precise saved selection is editable, including duplicate text and UTF-16 offsets', async t => {
  const { root, call, grant } = await fixture(t);
  const text = '原文🧪\r\n同一句话\r\n同一句话\r\n别处保留';
  const from = text.lastIndexOf('同一句话'), to = from + 4;
  fs.writeFileSync(path.join(root, file), text);
  const snapshot = { activeFile: file, selection: { text: '同一句话', from, to, truncated: false }, selectionCount: 1,
    documentLength: text.length, documentHash: sha(text), unsaved: false };
  const editor = {};
  grant.readEditor = async () => ({ context: snapshot, editor });
  const get = () => call('get_editor_context');
  const replace = selectionId => call('edit_selection', { selectionId, replace: '只改此处' });
  const id = (await get()).selectionId;
  assert.ok(id);
  await assert.rejects(call('write_file', { path: file, content: 'overwrite' }), /读/);
  snapshot.selection.from -= 6;
  snapshot.selection.to -= 6;
  await assert.rejects(replace(id), { code: 'SELECTION_STALE' });
  snapshot.selection.from = from;
  snapshot.selection.to = to;
  await assert.rejects(replace(id), { code: 'SELECTION_STALE' });
  for (const [field, value] of [['unsaved', true], ['selectionCount', 2], ['documentHash', sha('different')]]) {
    const original = snapshot[field];
    snapshot[field] = value;
    assert.equal((await get()).selectionId, undefined);
    snapshot[field] = original;
  }
  snapshot.selection.truncated = true;
  assert.equal((await get()).selectionId, undefined);
  snapshot.selection.truncated = false;
  const stale = await get();
  fs.writeFileSync(path.join(root, file), text.replace('保留', '更改'));
  await assert.rejects(replace(stale.selectionId), { code: 'SELECTION_STALE' });
  fs.writeFileSync(path.join(root, file), text);
  const current = await get();
  const result = await replace(current.selectionId);
  assert.ok(result.staged && !result.applied);
  assert.equal((await get()).selectionId, undefined);
  assert.equal((await call('get_document_context')).content, text.slice(0, from) + '只改此处' + text.slice(to));
  assert.equal((await call('read_file', { path: file, view: 'project' })).content, text);
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), text);
});

test('a context change while asking the author preserves the answer on refresh', async t => {
  const { call, grant } = await fixture(t);
  grant.askUser = async () => {
    db.prepare('UPDATE settings SET agent_config=? WHERE user_id=?').run(JSON.stringify({ allowWebAccess: false }), user.id);
    return { answer: '第二幅' };
  };
  await assert.rejects(call('ask_user', { question: '修改哪幅图？' }), { code: 'CONTEXT_REQUIRED' });
  assert.deepEqual((await call('get_task_context')).answers, [{ question: '修改哪幅图？', answer: '第二幅' }]);
});

test('long task context keeps rules in front and recovers every answer and memory without expanding access', async t => {
  const { call, info, id, grant } = await fixture(t, { intent: 'read' });
  assert.equal(info.contextPages, undefined);
  const answers = [];
  grant.askUser = async (_, __, { question }) => {
    const answer = '仅检查引用 ' + answers.length + '。'.repeat(1100);
    answers.push({ question, answer });
    return { answer };
  };
  for (let i = 0; i < 20; i++) await call('ask_user', { question: '本次范围 ' + i + '？' });
  const memories = db.transaction(() => Array.from({ length: 100 }, (_, i) =>
    createProjectMemory(db, { projectId: id, category: i === 0 ? 'constraint' : 'fact', pinned: i === 1,
      title: '约定 ' + i, content: '条目 ' + i + '。'.repeat(1600) })))();
  const latest = await call('get_task_context');
  assert.deepEqual(info.answers, []);
  assert.equal(latest.taskId, info.taskId);
  assert.equal(latest.goal, info.goal);
  assert.deepEqual(latest.rules, info.rules);
  assert.equal(latest.permissions.mode, 'read');
  assert.match(latest.rules.join('\n'), /本任务只读/);
  assert.doesNotMatch(latest.rules.join('\n'), /edit_selection|import_asset|用受管工具安装/);
  assert.ok(!latest.permissions.tools.includes('write_file'));
  assert.deepEqual(latest.memories.slice(0, 2).map(m => m.id), [memories[1].seq, memories[0].seq]);
  assert.deepEqual(latest.answers.at(-1), answers.at(-1));
  const text = JSON.stringify(latest);
  assert.ok(text.indexOf('"rules"') < text.indexOf('"answers":['));
  assert.ok(text.length < 25000);
  for (const section of ['answers', 'memories']) {
    const items = [...latest[section]];
    const seen = new Set();
    let cursor = latest.contextPages[section].nextCursor;
    while (cursor) {
      assert.ok(!seen.has(cursor));
      seen.add(cursor);
      const page = await call('get_task_context', { cursor });
      assert.equal(page.contextVersion, latest.contextVersion);
      assert.equal(page.taskId, info.taskId);
      assert.equal(page.section, section);
      assert.ok(page[section].length && !page.permissions && !page.rules && !page.config);
      if (section === 'answers') items.unshift(...page.answers);
      else items.push(...page.memories);
      cursor = page.nextCursor;
    }
    assert.equal(items.length, latest.contextPages[section].total);
    if (section === 'answers') assert.deepEqual(items, answers);
    else assert.deepEqual(new Map(items.map(m => [m.id, m.content])), new Map(memories.map(m => [m.seq, m.content])));
  }
  await call('ask_user', { question: '仍按此前约定？' });
  await assert.rejects(call('get_task_context', { cursor: latest.contextPages.answers.nextCursor }), { code: 'CONTEXT_REQUIRED' });
  const current = await call('get_task_context');
  const cursor = current.contextPages.memories.nextCursor;
  updateProjectMemory(db, { projectId: id, memoryId: memories[5].id, patch: { content: '变更未展开的条目' } });
  await assert.rejects(call('get_task_context', { cursor }), { code: 'CONTEXT_REQUIRED' });
  await assert.rejects(call('list_files'), { code: 'CONTEXT_REQUIRED' });
  const updated = await call('get_task_context');
  assert.notEqual(updated.contextVersion, current.contextVersion);
  await call('discard_task');
  await call('connect_task', { intent: 'read', goal: '新任务' });
  await assert.rejects(call('get_task_context', { cursor: updated.contextPages.memories.nextCursor }), { code: 'CONTEXT_REQUIRED' });
});

test('old plugins retain complete context, while basic grants only page fields already visible to them', async t => {
  for (const contextPaging of [false, true]) {
    const { call, id } = await fixture(t, { contextPaging, extended: false, intent: 'read' });
    for (let i = 0; i < 6; i++) createProjectMemory(db, { projectId: id, title: 'Item ' + i, content: 'x'.repeat(2000) });
    const result = await call('get_task_context');
    assert.equal(Object.hasOwn(result, 'answers'), false);
    assert.ok(!result.permissions.tools.includes('read_project_memory'));
    assert.ok(!result.permissions.tools.includes('edit_draft'));
    if (contextPaging) {
      const page = await call('get_task_context', { cursor: result.contextPages.memories.nextCursor });
      assert.equal(result.memories.length + page.memories.length, 6);
    } else {
      assert.equal(result.contextPages, undefined);
      assert.equal(result.memories.length, 6);
    }
  }
});

test('a save acknowledges its own memory receipt without accepting concurrent settings changes', async t => {
  const { call, grant, info } = await fixture(t, { config: { allowWebAccess: false } });
  grant.notify = () => db.prepare('UPDATE settings SET agent_config=? WHERE user_id=?').run('{}', user.id);
  const saved = await call('save_project_memory', { title: 'Symbols', content: 'N is the sample size.' });
  assert.notEqual(saved.contextVersion, info.contextVersion);
  await assert.rejects(call('list_files'), { code: 'CONTEXT_REQUIRED' });
  const refreshed = await call('get_task_context');
  assert.equal(refreshed.memories[0].id, saved.memory.id);
  assert.notEqual(refreshed.contextVersion, saved.contextVersion);
  assert.equal(refreshed.permissions.web, true);
});

test('oversized style guides and enabled skills remain available independently of the overview', async t => {
  const { call } = await fixture(t);
  const guide = { name: 'Long guide', category: 'text', instructions: '保留原始数据。'.repeat(1000) };
  const previous = getActiveStylePresets(user.id).find(item => item.category === 'text');
  setActiveStylePreset(user.id, 'text', createStylePreset(user.id, guide));
  t.after(() => setActiveStylePreset(user.id, 'text', previous?.id ?? null));
  for (let i = 0; i < 10; i++) {
    const name = createSkill(user.id, 'context-test-' + i, '#'.repeat(200));
    t.after(() => deleteSkill(user.id, name));
  }
  const overview = await call('get_task_context');
  assert.ok(!overview.styles.some(item => item.name === guide.name));
  assert.ok(!Object.hasOwn(overview, 'settingsVersion') && !Object.hasOwn(overview, 'config'));
  const more = section => call('get_task_context', { cursor: overview.contextPages[section].nextCursor });
  const style = await more('styles');
  assert.equal(style.styles.find(item => item.name === guide.name).instructions, guide.instructions);
  assert.equal(style.nextCursor, null);
  const skills = await more('skills');
  assert.ok(skills.skills.length);
  assert.equal([...overview.skills, ...skills.skills].filter(item => item.name.startsWith('context-test-')).length, 10);
  assert.ok((await call('read_skill', { name: skills.skills.at(-1).name })).text);
});

test('file metadata and paging work for read tasks without silently granting edit coverage', async t => {
  const { call, root, info } = await fixture(t, { intent: 'read' });
  assert.ok(info.permissions.tools.includes('inspect_file'));
  assert.ok(info.permissions.tools.includes('get_editor_context'));
  assert.ok(!info.permissions.tools.includes('edit_selection'));
  assert.equal(info.permissions.assetFormats, undefined);
  fs.writeFileSync(path.join(root, 'data.dat'), 'α=β\n2');
  assert.equal((await call('read_file', { path: 'data.dat' })).content, 'α=β\n2');
  const { files, nextOffset } = await call('list_files', { directory: '', limit: 1 });
  assert.equal(files.length, 1);
  assert.equal(nextOffset, 1);
  assert.equal((await call('inspect_file', { path: file })).sha256, sha(manuscript));
  const repair = await fixture(t);
  await repair.call('inspect_file', { path: file });
  await assert.rejects(repair.call('edit_file', { path: file, search: 'Alpha', replace: 'Gamma' }), /读/);
});

test('MCP shares native range gates, project memory, staged project files and direct workspace edits', async t => {
  const { root, call } = await fixture(t);
  const read = args => call('read_file', { path: file, ...args });
  await read({ find: 'Alpha' });
  await assert.rejects(call('edit_file', { path: file, search: 'Beta', replace: 'Zeta' }), /读取|范围/);
  const text = await read({ purpose: 'source' });
  assert.equal(text.purpose, 'source');
  assert.equal(text.nextOffset, null);
  const edited = await call('edit_file', { path: file, search: 'Alpha', replace: 'Gamma', baseHash: text.version });
  const page = await read({ offset: 3, limit: 1 });
  assert.equal(page.content, 'Gamma');
  assert.equal(page.nextOffset, 4);
  assert.equal(page.version, edited.version);
  assert.equal(page.view, 'effective');
  assert.equal((await read({ view: 'project' })).content, manuscript);
  const draft = await read();
  await call('edit_draft', { path: file, search: 'Beta', replace: 'Delta', version: draft.version });
  assert.equal((await read({ startLine: 5, endLine: 5 })).content, 'Delta');
  const location = '_workspace/study.txt';
  assert.equal((await call('write_file', { path: location, content: 'notes' })).version, sha('notes'));
  assert.match((await call('read_workspace')).text, /notes/);
  await call('copy_to_project', { workspacePath: location, targetPath: 'notes.txt' });
  assert.equal((await call('read_file', { path: 'notes.txt' })).content, 'notes');
  assert.ok(!fs.existsSync(path.join(root, 'notes.txt')));
  await call('delete_file', { path: location });
  assert.ok(!fs.existsSync(path.join(root, location)));
  const { memory } = await call('save_project_memory', { title: 'Notation', content: 'Use N', pinned: true });
  assert.equal((await call('read_project_memory', { query: 'Notation' })).items[0].id, memory.id);
  assert.equal((await call('get_task_context')).memories.length, 1);
  await call('save_project_memory', { id: memory.id, action: 'delete' });
  assert.equal((await call('read_project_memory')).count, 0);
  await assert.rejects(call('finish_task', { summary: 'test' }), { code: 'COMPILE_REQUIRED' });
  await call('discard_task');
  assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), manuscript);
});

test('adjacent read windows permit a cross-line replacement and reverting it returns the original version', async t => {
  for (const extended of [false, true]) {
    const { root, call } = await fixture(t, { extended });
    const source = 'Unseen\rAlpha\rBeta\rEnd';
    fs.writeFileSync(path.join(root, file), source);
    const oneLine = startLine => call('read_file', { path: file, startLine, endLine: startLine });
    const { version } = await oneLine(2);
    const change = { path: file, version, search: 'Alpha\rBeta', replace: '$$a+b$$ and $&' };
    await assert.rejects(call('edit_draft', change), { code: 'READ_REQUIRED' });
    await oneLine(3);
    const edited = await call('edit_draft', change);
    assert.ok(edited.changed && edited.staged && !edited.applied);
    assert.equal((await oneLine(2)).content, change.replace);
    const reverse = { path: file, search: change.replace, replace: change.search };
    const restored = extended ? await call('edit_file', reverse) : await call('edit_draft', { ...reverse, version: edited.version });
    assert.equal(restored.version, version);
    assert.ok(restored.changed && !restored.staged && !restored.applied);
    assert.equal(restored.pendingFiles, 0);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), source);
  }
});

test('basic, native and parallel editing enforce the same literal match and manuscript boundaries', async t => {
  const { call, root } = await fixture(t, { config: { collaborationTier: 'full' } });
  fs.writeFileSync(path.join(root, file), 'aaa\nReplace me');
  const { version } = await call('read_file', { path: file });
  const ambiguous = { path: file, search: 'aa', replace: 'X' };
  await assert.rejects(call('edit_draft', { ...ambiguous, version }), { code: 'NOT_UNIQUE' });
  await assert.rejects(call('edit_file', ambiguous), { code: 'EDIT_SEARCH_AMBIGUOUS' });
  const tasks = [ambiguous, { path: file, search: 'Replace me', replace: '$$b$$' }].map((edit, i) => ({
    id: 'branch' + i, task: 'correct math', edits: [edit], scope: [{ path: file, startLine: i + 1, endLine: i + 1 }],
  }));
  await assert.rejects(call('run_parallel_edits', { tasks }), /唯一/);
  tasks[0].edits[0] = { ...ambiguous, search: 'aaa', replace: '$&' };
  const merged = await call('run_parallel_edits', { tasks });
  assert.equal(merged.pendingFiles, 1);
  assert.equal((await call('read_file', { path: file })).content, '$&\n$$b$$');
  const letter = 'Dear Editor\nText';
  fs.writeFileSync(path.join(root, 'upload.tex'), letter);
  const original = await call('read_file', { path: 'upload.tex' });
  const replacement = { path: 'upload.tex', search: 'Dear Editor', replace: 'Heading' };
  await assert.rejects(call('edit_draft', { ...replacement, version: original.version }), { code: 'MANUSCRIPT_SCOPE' });
  await assert.rejects(call('edit_file', replacement), { code: 'MANUSCRIPT_SCOPE' });
  tasks[0].edits[0] = replacement;
  tasks[0].scope = [{ path: 'upload.tex' }];
  await assert.rejects(call('run_parallel_edits', { tasks }), { code: 'MANUSCRIPT_SCOPE' });
  assert.equal((await call('read_file', { path: 'upload.tex' })).content, letter);
});

test('an author answer can clarify the manuscript scope without granting any new authority', async t => {
  const { call, grant } = await fixture(t);
  grant.askUser = async () => ({ answer: '只处理论文正文' });
  await call('ask_user', { question: '要处理哪些材料？' });
  await assert.rejects(call('write_file', { path: 'separate.txt', content: 'report' }), { code: 'MANUSCRIPT_SCOPE' });
  assert.deepEqual((await call('task_status')).files, []);
});

test('progress, questions and plans distinguish actual reads, staged deletions and immediate workspace changes', async t => {
  const { call, grant, root } = await fixture(t, { config: { collaborationTier: 'full' } });
  const report = summary => call('report_progress', { summary });
  const unsupported = { code: 'UNVERIFIED_CLAIM' };
  grant.askUser = async () => assert.fail('an unsupported claim was sent to the author');
  await assert.rejects(report('已读取 main.tex。'), unsupported);
  await assert.rejects(call('ask_user', { question: '编译已通过。你要继续吗？' }), unsupported);
  await assert.rejects(call('plan_task_graph', { scenario: 'edit', summary: '已修改 main.tex。', agents: [] }), unsupported);
  await call('get_document_context');
  assert.ok((await report('已读取 main.tex。')).ok);
  fs.writeFileSync(path.join(root, 'old.tex'), 'older');
  await call('delete_file', { path: 'old.tex' });
  await assert.rejects(report('已删除 old.tex。'), unsupported);
  assert.ok((await report('已暂存 old.tex 的删除提案。')).ok);
  const workspace = '_workspace/temp.tex';
  await call('write_file', { path: workspace, content: 'temps' });
  await assert.rejects(report('已删除 _workspace/temp.tex。'), unsupported);
  await call('delete_file', { path: workspace });
  assert.ok((await report('已删除 _workspace/temp.tex。')).ok);
});

test('MCP plans and merges disjoint external branches without paying for an internal model', async t => {
  const { call } = await fixture(t, { config: { collaborationTier: 'full' } });
  await call('read_file', { path: file });
  const tasks = [3, 5].map((line, i) => ({ id: 'worker' + i, task: 'change wording', scope: [{ path: file, startLine: line, endLine: line }] }));
  assert.equal((await call('run_parallel_edits', { tasks })).planned, true);
  tasks[0].edits = [{ path: file, search: 'Alpha', replace: 'Gamma' }];
  tasks[1].edits = [{ path: file, search: 'Middle', replace: 'False' }];
  await assert.rejects(call('run_parallel_edits', { tasks }));
  assert.equal((await call('read_file', { path: file })).content, manuscript);
  tasks[1].edits[0].search = 'Beta';
  assert.equal((await call('run_parallel_edits', { tasks })).merged, true);
  assert.equal((await call('read_file', { path: file })).content, manuscript.replace('Alpha', 'Gamma').replace('Beta', 'False'));
  const plan = await call('plan_task_graph', { scenario: 'edit', summary: 'Review edits', agents: [] });
  assert.equal(plan.nextAction, 'continue');
  assert.deepEqual((await call('run_agent_graph', { phase: 'all' })).reports, []);
  await call('plan_task_graph', { scenario: 'edit', summary: 'Review edits', agents: ['reviewer'] });
  await assert.rejects(call('run_agent_graph', { phase: 'review' }), /模型/);
});

const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const asset = 'figs/图 6.png';
const sha = data => createHash('sha256').update(data).digest('hex');
const begin = (call, data = picture, extra = {}) =>
  call('import_asset', { targetPath: asset, sha256: sha(data), ...extra });
const send = (call, { uploadId }, data = picture, extra = {}) => call('import_asset_chunk',
  { uploadId, offset: 0, total: data.length, dataBase64: data.toString('base64'), ...extra });

test('GIF and WebP imports share the native image viewer and stay out of the original project', async t => {
  const { call, root, session } = await fixture(t);
  for (const [ext, encoded] of [['gif', 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='],
    ['webp', 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89']]) {
    const targetPath = 'figures/icon.' + ext;
    const bytes = Buffer.from(encoded, 'base64');
    await assert.rejects(send(call, await begin(call, picture, { targetPath })), { code: 'ASSET_FORMAT' });
    await send(call, await begin(call, bytes, { targetPath }), bytes);
    const info = await call('inspect_file', { path: targetPath });
    assert.ok(info.staged);
    assert.equal(info.sha256, sha(bytes));
    assert.equal((await session.call('view_image', { path: targetPath })).images[0].mediaType, 'image/' + ext);
    assert(!fs.existsSync(path.join(root, targetPath)));
  }
});

test('MCP asset protocol is private to a single extended repair task and accepts no local path', async t => {
  for (const [options, code] of [[{ extended: false }, 'EXTENDED_REQUIRED'], [{ intent: 'read' }, 'READ_ONLY']]) {
    const { info, call } = await fixture(t, options);
    assert.equal(info.permissions.tools.includes('import_asset'), false);
    await assert.rejects(begin(call), { code });
    await assert.rejects(send(call, { uploadId: 'x' }), { code });
  }
  const { call, info } = await fixture(t);
  const second = await fixture(t);
  assert(!info.permissions.tools.includes('import_asset_chunk'));
  for (const targetPath of ['../file.png', 'figs/.hidden/p.png', 'figs\\p.png', 'x.tex', '_workspace/x.png',
    'C:/x.png', 'figs/NUL.jpg', 'figs/img.pdf:stream.jpg', 'responseletter.pdf'])
    await assert.rejects(begin(call, picture, { targetPath }));
  await assert.rejects(begin(call, picture, { localPath: 'C:/file.png' }), { code: 'INVALID_ARGUMENTS' });
  const transfer = await begin(call);
  await assert.rejects(send(second.call, transfer), { code: 'UPLOAD_EXPIRED' });
  await call('task_status');
  await assert.rejects(send(call, transfer), { code: 'UPLOAD_EXPIRED' });
  const interrupted = await begin(call);
  await call('discard_task');
  await call('connect_task', { goal: 'New repair', intent: 'repair' });
  await assert.rejects(send(call, interrupted), { code: 'UPLOAD_EXPIRED' });
});

test('MCP rejects corrupt, missing, oversized or replayed data without contaminating the draft', async t => {
  const { call, root } = await fixture(t);
  const chunk = Buffer.alloc(512 * 1024);
  for (const extra of [{ total: 0 }, { offset: 2 }, { total: 20 * 1024 * 1024 + 1 },
    { dataBase64: picture.toString('base64').replace(/^./, '!') }, { path: asset }]) {
    const transfer = await begin(call);
    await assert.rejects(send(call, transfer, picture, extra), { code: 'UPLOAD_INVALID' });
    await assert.rejects(send(call, transfer), { code: 'UPLOAD_EXPIRED' });
  }
  const partial = await begin(call);
  assert.deepEqual(await send(call, partial, chunk, { total: chunk.length + 1 }), { received: chunk.length });
  await assert.rejects(send(call, partial, picture, { offset: chunk.length, total: chunk.length + picture.length }),
    { code: 'UPLOAD_INVALID' });
  await assert.rejects(send(call, await begin(call, chunk)), { code: 'HASH_MISMATCH' });
  await assert.rejects(send(call, await begin(call, picture, { targetPath: 'fake.pdf' })), { code: 'ASSET_FORMAT' });
  assert.deepEqual((await call('task_status')).files, []);
  assert(!fs.existsSync(path.join(root, 'figs')));
  const complete = await begin(call);
  const result = await send(call, complete);
  assert.equal(result.applied, false);
  assert.equal(result.staged, true);
  assert.equal(result.bytes, picture.length);
  assert.equal(result.sha256, sha(picture));
  assert.equal((await send(call, await begin(call))).changed, false);
  await assert.rejects(send(call, complete), { code: 'UPLOAD_EXPIRED' });
  assert.deepEqual((await call('task_status')).files, [asset]);
  assert.equal((await call('list_files')).files.find(f => f.path === asset).staged, true);
  await assert.rejects(call('finish_task', { summary: 'need preview' }), { code: 'COMPILE_REQUIRED' });
  await call('discard_task');
  assert(!fs.existsSync(path.join(root, 'figs')));
  assert.deepEqual(fs.readdirSync(path.join(root, '_workspace')), []);
});

test('replacement requires intent, checks the live baseline twice and supports reverting to original bytes', async t => {
  const { call, root } = await fixture(t);
  const dest = path.join(root, asset);
  const other = Buffer.from(picture);
  other[30] ^= 1;
  fs.mkdirSync(path.dirname(dest));
  fs.writeFileSync(dest, picture);
  assert.equal((await send(call, await begin(call))).staged, false);
  await assert.rejects(begin(call, other), { code: 'FILE_EXISTS' });
  const options = { overwrite: true };
  const active = await begin(call, other, options);
  fs.writeFileSync(dest, 'new version');
  await assert.rejects(send(call, active, other), { code: 'BASE_CHANGED' });
  assert.deepEqual((await call('task_status')).files, []);
  fs.writeFileSync(dest, picture);
  const replaced = await send(call, await begin(call, other, options), other);
  assert(replaced.changed && replaced.staged);
  assert.deepEqual(fs.readFileSync(dest), picture);
  await assert.rejects(begin(call), { code: 'FILE_EXISTS' });
  const reverted = await send(call, await begin(call, picture, options));
  assert(reverted.changed && !reverted.staged);
  assert.deepEqual((await call('task_status')).files, []);
  assert.deepEqual(fs.readFileSync(dest), picture);
});

const native = process.platform === 'win32' && fs.existsSync(path.join(process.env.CORELATEX_RUNTIME_DIR, 'tex/bin/windows/pdflatex.exe'));
test('real native compile → MCP review → keep one change and decline the other', { skip: !native, timeout: 150000 }, async t => {
  const { id, call, root } = await fixture(t);
  await call('read_file', { path: file });
  await call('write_file', { path: file, content: manuscript.replace('Alpha', 'A').replace('Beta', 'B') });
  const preview = await call('compile_and_preview', { pages: 'all' });
  assert.equal(preview.status, 'succeeded', JSON.stringify(preview).slice(0, 600));
  const { proposal } = await call('finish_task', { summary: 'Two changes' });
  assert.equal((await call('task_status')).summary, 'Two changes');
  assert.equal((await call('finish_task', { summary: 'retry' })).summary, 'Two changes');
  const source = () => fs.readFileSync(path.join(root, file), 'utf8');
  assert.equal(source(), manuscript);
  const snapshot = getReviewSnapshot(id, file, proposal.id);
  const decide = (snapshot, line, action) => resolveReviewHunk(id, file, { ...snapshot, action,
    baseFrom: line, baseTo: line, docFrom: line, docTo: line });
  const next = decide(snapshot, 3, 'accept');
  assert.equal(source(), manuscript.replace('Alpha', 'A'));
  assert.ok(next.pending);
  assert.equal(decide(next, 5, 'revert').pending, false);
  assert.equal(source(), manuscript.replace('Alpha', 'A'));
  assert.equal((await call('task_status')).state, 'accepted');
});
