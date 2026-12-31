import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const realTex = process.platform === 'win32' && ['CoreLatex.Isolate.exe','tex/bin/windows/pdflatex.exe'].every(p => fs.existsSync(path.join(runtime,p)));
const live = process.env.CORELATEX_MCP_LIVE_PACKAGES === '1';
const paper = ['\\documentclass{article}', '\\begin{document}', 'Before', '\\end{document}'].join('\n');
async function client(config, children) {
  const child = spawn(config.command, config.args, {
    windowsHide: true, env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let serial = 0;
  const send = data => child.stdin.write(JSON.stringify({ jsonrpc:'2.0', ...data }) + '\n');
  const request = async (method, params) => {
    send({ id: ++serial, method, params });
    const { value } = await lines.next();
    assert.ok(value, 'MCP server exited');
    const reply = JSON.parse(value);
    assert.equal(reply.id, serial);
    assert.ok(!reply.error, JSON.stringify(reply.error));
    return reply.result;
  };
  await request('initialize', { protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{ name:'test', version:'1' } });
  send({ method:'notifications/initialized' });
  const { tools } = await request('tools/list', {});
  assert.ok(!tools.some(t => /approve|apply|shell|exec/.test(t.name)));
  assert.ok(['write_file','delete_file','edit_file'].every(name => tools.some(t => t.name === name)));
  return async (name, args = {}, expectedError) => {
    const reply = await request('tools/call', { name, arguments: args });
    const result = JSON.parse(reply.content[0].text);
    if (expectedError) {
      assert.ok(reply.isError, name + ' should fail');
      assert.match(result.code, expectedError, result.message);
    } else assert.ok(!reply.isError, name + ' ' + JSON.stringify(result).slice(0,500));
    return { ...result, imageCount: reply.content.length - 1 };
  };
}

test('paired MCP stdio, desktop only grants, task guards and native review', {
  skip: process.platform !== 'win32', timeout: 300_000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex MCP 测试 '));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  process.env.CORELATEX_DATA_DIR = data;
  process.env.CORELATEX_MCP_PROFILE_DIR = path.join(data, 'profile');
  const { desktopSession } = await import('../src/desktop.js');
  const { startServer } = await import('../src/index.js');
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  const { acceptChangeset, getChangeset, getFileDiff, listChangesets } = await import('../src/services/agent/changesets.js');
  const session = desktopSession(), children = [];
  const db = getDb();
  const id = db.prepare("INSERT INTO projects (name,owner_id,public_id,tex_version) VALUES ('论文',?,'paper','system')").run(session.user.id).lastInsertRowid;
  const root = projectDir(id);
  fs.mkdirSync(path.join(root, '_workspace'), { recursive: true });
  fs.writeFileSync(path.join(root, '_workspace/notes.tex'), 'Private');
  const file = path.join(root, 'main.tex');
  fs.writeFileSync(file, paper);
  let server;
  async function start() {
    server = startServer(0, '127.0.0.1', session);
    await once(server, 'listening');
  }
  const close = async () => {
    if (server?.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  };
  t.after(async () => {
    for (const child of children) child.stdin.end();
    await close();
    resetDb();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 4 });
  });
  await start();
  function api(method = 'GET', mode, extra = '', key = session.key) {
    return fetch('http://127.0.0.1:' + server.address().port + '/api/projects/paper/desktop-mcp' + extra, {
      method, headers: { 'X-CoreLatex-Window':key, 'Content-Type':'application/json' },
      body: mode ? JSON.stringify({ mode }) : undefined,
    });
  }
  const pair = async mode => {
    const response = await api('POST', mode);
    assert.equal(response.status, 200);
    const {config} = await response.json();
    return config.mcpServers.corelatex;
  };
  assert.equal((await api('GET', undefined, '', 'bad')).status,403);
  assert.equal((await api('POST','admin')).status,400);
  assert.equal((await (await api()).json()).enabled,false);
  const roConfig = await pair('read');
  const ro = await client(roConfig, children);
  const repair = { intent:'repair', goal:'修复论文排版' };
  await ro('connect_task', repair, /READ_ONLY/);
  const info = await ro('connect_task', {intent:'read',goal:'查找错误'});
  assert.equal(info.project.name,'论文');
  assert.ok(info.rules.length);
  assert.ok((await (await api()).json()).active);
  assert.ok(!('config' in (await (await api()).json())));
  assert.deepEqual((await ro('list_files')).files.map(f=>f.path),['main.tex']);
  for (const p of ['_workspace/notes.tex','../main.tex','.preview/main.tex','C:/main.tex']) {
    await ro('read_file',{path:p},/PATH|ARGUMENT/);
  }
  const edit = { path:'main.tex', search:'Before', replace:'After', version:(await ro('read_file',{path:'main.tex'})).version };
  await ro('edit_draft',edit,/READ_ONLY/);
  await ro('install_tex_packages',{packages:['unknown']},/READ_ONLY/);
  const config = await pair('repair');
  await ro('connect_task',repair,/CONNECTION/);
  await close();
  await start();
  const call = await client(config, children);
  const task = await call('connect_task',repair);
  assert.equal(task.intent,'repair');
  await call('edit_draft',edit,/READ_REQUIRED/);
  await call('read_file',{path:'main.tex',endLine:2});
  await call('edit_draft',edit,/READ_REQUIRED/);
  await call('install_tex_packages',{packages:['unknown']},/NO_MISSING_PACKAGE/);
  db.prepare('UPDATE settings SET chinese_support=1 WHERE user_id=?').run(session.user.id);
  await call('list_files',{},/CONTEXT_REQUIRED/);
  assert.ok((await call('get_task_context')).chineseAlignment);
  await call('read_file',{path:'main.tex'});
  await call('edit_draft', edit);
  await call('edit_draft', edit, /STALE_VERSION/);
  const summary = {summary:'已修复'};
  await call('finish_task',summary,/COMPILE_REQUIRED/);
  assert.equal(fs.readFileSync(file,'utf8'),paper);
  await call('discard_task');
  if (realTex) {
    t.diagnostic('Running native TeX and MCP compile checks with ' + (live ? 'live' : 'offline') + ' package checks.');
    const missing = paper.replace('\\begin{document}', '\\usepackage{tabulary}\n\\begin{document}');
    fs.writeFileSync(file,missing);
    await call('connect_task',repair);
    const diagnostics = await call('compile_and_preview');
    assert.equal(diagnostics.status,'failed',JSON.stringify(diagnostics).slice(0,700));
    assert.ok(diagnostics.missingFiles.includes('tabulary.sty'), JSON.stringify(diagnostics).slice(0,700));
    await call('install_tex_packages',{packages:['tabulary']},/UNVERIFIED_PACKAGE/);
    await call('search_tex_packages',{query:'other.sty'},/NOT_A_DEPENDENCY/);
    if (live) {
      const list = await call('search_tex_packages',{query:'tabulary.sty'});
      assert.deepEqual(list.packages,['tabulary']);
      const fixed = await call('install_tex_packages',{packages:['tabulary']});
      assert.equal(fixed.status,'succeeded',JSON.stringify(fixed).slice(0,500));
      assert.ok(fixed.installed.includes('tabulary'));
      const noReview = await call('finish_task',summary);
      assert.equal(noReview.state,'completed');
      assert.ok(noReview.formalBuild);
      t.diagnostic('Real TeX Live installation and automatic rebuild succeeded for ' + fixed.installed.join(', '));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM changesets').get().n,0);
    } else await call('discard_task');
    fs.writeFileSync(file,paper);
    const { taskId } = await call('connect_task',repair);
    await call('read_file',{path:'main.tex'});
    await call('edit_draft',edit);
    const pages = fs.existsSync(path.join(runtime,'poppler/Library/bin/pdfinfo.exe'));
    const result = await call('compile_and_preview',pages?{pages:'1'}:{});
    assert.equal(result.status,'succeeded',JSON.stringify(result).slice(0,500));
    if (pages) assert.equal(result.imageCount,1,JSON.stringify(result).slice(0,500));
    assert.ok(!fs.existsSync(path.join(root,'.preview/_workspace')));
    fs.writeFileSync(path.join(root,'new.tex'),'local edit');
    await call('finish_task',summary,/COMPILE_REQUIRED/);
    await call('compile_and_preview');
    const reviewed = await call('finish_task',summary);
    assert.equal(reviewed.state,'review_ready');
    assert.equal((await call('finish_task',summary)).proposal.id, reviewed.proposal.id);
    const { id: proposalId } = reviewed.proposal;
    // Exercise the same review compile and PDF as the editor. Each build
    // renders the current review, not a copy from a particular MCP task.
    async function preview(pageCount) {
      const base = 'http://127.0.0.1:' + server.address().port;
      const headers = { 'X-CoreLatex-Window': session.key, 'Content-Type': 'application/json' };
      const response = await fetch(base + '/api/projects/paper/compile', { headers, method: 'POST', body: '{}' });
      const job = await response.json();
      assert.equal(job.status, 'success', JSON.stringify(job.errors));
      assert.equal(job.reviewPreview, true);
      const pdf = await fetch(base + job.pdfUrl, { headers });
      assert.equal(pdf.status, 200);
      assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
      const log = await (await fetch(base + job.logUrl, { headers })).text();
      const output = /Output written on [^\n]+\((\d+) pages?[,)]/.exec(log);
      assert.equal(Number(output?.[1]), pageCount, log.slice(-600));
    }
    await preview(1);
    assert.equal(fs.readFileSync(file,'utf8'),paper);
    const cs = getChangeset(proposalId);
    assert.equal(cs.externalAgent,'CoreLatex MCP');
    const diff = getFileDiff(proposalId, 'main.tex');
    acceptChangeset(proposalId,'main.tex',diff.proposalRevision,diff.reviewedContentHash);
    assert.equal(fs.readFileSync(file,'utf8'),paper.replace('Before','After'));
    assert.equal(fs.existsSync(path.join(data, 'mcp-previews')), false);
    assert.equal((await call('task_status',{taskId})).state,'accepted');
    t.diagnostic('Verified PDF, stale input rejection, deferred review and author acceptance.');

    await t.test('a new repair task can revise an unapproved draft without publishing either round', async () => {
      const main = { path: 'main.tex' };
      const original = fs.readFileSync(file, 'utf8');
      const draft = original.replace('After', 'First pass');
      const secondPage = 'First pass\n\\newpage\nSecond pass';
      const first = await call('connect_task', repair);
      const { version } = await call('read_file', main);
      await call('edit_draft', { ...main, version, search: 'After', replace: 'First pass' });
      assert.equal((await call('compile_and_preview')).status, 'succeeded');
      const { state, proposal } = await call('finish_task', summary);
      assert.equal(state, 'review_ready');
      const before = getFileDiff(proposal.id, main.path);
      assert.equal(before.after, draft);
      await preview(1);

      // A separate stdio client must resume the persisted draft, including after a discarded attempt.
      const next = await client(config, children);
      await next('connect_task', repair);
      const pending = await next('read_file', main);
      assert.equal(pending.content, draft);
      assert.notEqual(pending.version, version);
      assert.equal((await next('finish_task', { summary: '无需调整' })).state, 'completed');
      assert.deepEqual(getFileDiff(proposal.id, main.path), before);

      await next('connect_task', repair);
      const abandoned = await next('read_file', main);
      await next('edit_draft', { ...main, version: abandoned.version, search: 'First pass', replace: 'Abandoned' });
      assert.equal((await next('discard_task')).state, 'discarded');
      assert.deepEqual(getFileDiff(proposal.id, main.path), before);
      await preview(1);
      assert.equal(fs.readFileSync(file, 'utf8'), original);

      const second = await next('connect_task', repair);
      assert.notEqual(second.taskId, first.taskId);
      const current = await next('read_file', main);
      assert.equal(current.content, draft);
      await next('edit_draft', { ...main, version: current.version, search: 'First pass', replace: secondPage });
      await next('finish_task', summary, /COMPILE_REQUIRED/);
      const build = await next('compile_and_preview', pages ? { pages: '2' } : {});
      assert.equal(build.status, 'succeeded', JSON.stringify(build).slice(0, 500));
      if (pages) assert.equal(build.imageCount, 1);
      const updated = await next('finish_task', summary);
      assert.equal(updated.state, 'review_ready');
      assert.equal(updated.proposal.id, proposal.id);
      assert.deepEqual(listChangesets(id).map(cs => cs.files.map(f => f.filePath)), [[main.path]]);
      await preview(2);
      const latest = getFileDiff(proposal.id, main.path);
      assert.ok(latest.proposalRevision > before.proposalRevision);
      assert.equal(latest.before, original);
      assert.equal(latest.after, original.replace('After', secondPage));
      assert.throws(() => acceptChangeset(proposal.id, main.path, before.proposalRevision, before.reviewedContentHash), { status: 409 });
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal((await next('task_status', { taskId: first.taskId })).state, 'review_ready');
      acceptChangeset(proposal.id, main.path, latest.proposalRevision, latest.reviewedContentHash);
      assert.equal(fs.readFileSync(file, 'utf8'), latest.after);
      for (const { taskId } of [first, second]) assert.equal((await next('task_status', { taskId })).state, 'accepted');
    });
  } else t.diagnostic('Optional TeX fixtures not installed. Only project and authorization tests ran.');
  await api('DELETE');
  assert.equal((await (await api()).json()).enabled,false);
  await call('connect_task',repair,/CONNECTION/);
});
