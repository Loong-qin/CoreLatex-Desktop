import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const nativeTex = ['CoreLatex.Isolate.exe', 'tex/bin/windows/pdflatex.exe'].every(p => fs.existsSync(path.join(runtime, p)));

// A grayscale ramp in a one-page PDF. Its uncompressed pixels alone fill a
// 4 MiB pipe frame. Latin-1 keeps xref offsets equal to string indices.
function figurePdf() {
  const pixels = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i).repeat(8 * 2048)).join('');
  const paint = 'q 128 0 0 128 0 0 cm /Ramp Do Q\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 128 128] /Resources << /XObject << /Ramp 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + paint.length + ' >>\nstream\n' + paint + 'endstream',
    '<< /Type /XObject /Subtype /Image /Width 2048 /Height 2048 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ' +
      pixels.length + ' >>\nstream\n' + pixels + '\nendstream',
  ];
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', xref = '0000000000 65535 f \n';
  for (const [i, object] of objects.entries()) {
    xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
    pdf += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const size = objects.length + 1;
  return Buffer.from(pdf + 'xref\n0 ' + size + '\n' + xref + 'trailer\n<< /Size ' + size +
    ' /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n', 'latin1');
}

async function client(child) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = data => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
  let serial = 0;
  async function request(method, params) {
    const id = ++serial;
    send({ id, method, params });
    const { value } = await lines.next();
    assert.ok(value, 'MCP plugin exited');
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert.ifError(reply.error);
    return reply.result;
  }
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  send({ method: 'notifications/initialized' });
  assert.ok((await request('tools/list', {})).tools.some(tool => tool.name === 'import_asset'));
  return async (name, args = {}, expectedError) => {
    const reply = await request('tools/call', { name, arguments: args });
    const result = JSON.parse(reply.content[0].text);
    assert.equal(!!reply.isError, !!expectedError, name + ' ' + JSON.stringify(result).slice(0, 400));
    if (typeof expectedError === 'string') assert.equal(result.code, expectedError, result.message);
    return result;
  };
}

test('paired MCP stdio imports an external PDF for draft compilation and separate author review', {
  skip: process.platform !== 'win32', timeout: 150_000,
}, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex MCP 插图 '));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  process.env.CORELATEX_DATA_DIR = path.join(temp, 'data');
  process.env.CORELATEX_MCP_PROFILE_DIR = path.join(temp, 'profile');
  const { desktopSession } = await import('../src/desktop.js');
  const { startServer } = await import('../src/index.js');
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  const session = desktopSession();
  const server = startServer(0, '127.0.0.1', session);
  let child;
  t.after(async () => {
    child?.stdin.end();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    resetDb();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/projects/paper/';
  async function api(route, body, expected = 200) {
    const response = await fetch(new URL(route, url), {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'X-CoreLatex-Window': session.key, 'Content-Type': 'application/json' },
    });
    assert.equal(response.status, expected, route);
    if (response.headers.get('content-type')?.startsWith('application/pdf')) return Buffer.from(await response.arrayBuffer());
    return response.json();
  }

  const id = getDb().prepare("INSERT INTO projects(name,owner_id,public_id,tex_version) VALUES('论文',?,'paper','system')")
    .run(session.user.id).lastInsertRowid;
  const root = projectDir(id), main = path.join(root, 'main.tex');
  const obsolete = path.join(root, 'obsolete.tex');
  const localPath = path.join(temp, '外部 插图.pdf'), targetPath = 'figs/ramp.pdf', target = path.join(root, targetPath);
  const pdf = figurePdf(), sha256 = hash('sha256', pdf);
  const asset = { localPath, sha256, targetPath };
  // Neither the original source nor the edited source without the PDF can compile.
  const paper = ['\\documentclass{article}', '\\usepackage{graphicx}', '\\begin{document}',
    '\\includegraphics[width=3cm]{missing.pdf}', '\\end{document}'].join('\n');
  const revised = paper.replace('missing.pdf', targetPath);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(main, paper);
  fs.writeFileSync(obsolete, 'old content');
  fs.writeFileSync(localPath, pdf);
  function unchanged() {
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(main, 'utf8'), paper);
    assert.equal(fs.readFileSync(obsolete, 'utf8'), 'old content');
  }

  const { config } = await api('desktop-mcp', { mode: 'repair', extended: true });
  const plugin = config.mcpServers.corelatex;
  child = spawn(plugin.command, plugin.args, {
    windowsHide: true, env: { ...process.env, ...plugin.env }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  await once(child, 'spawn');
  const call = await client(child);
  const task = await call('connect_task', { intent: 'repair', goal: '修复论文插图引用' });
  assert.ok(task.permissions.extended && task.permissions.tools.includes('import_asset'));
  await call('import_asset', { ...asset, sha256: '0'.repeat(64) }, true);
  assert.deepEqual((await call('task_status')).files, []);
  const imported = await call('import_asset', asset);
  assert.equal(imported.path, targetPath);
  assert.equal(imported.bytes, pdf.length);
  assert.equal(imported.sha256, sha256);
  assert.equal(imported.staged, true);
  assert.ok((await call('list_files')).files.some(f => f.path === targetPath && f.staged));
  unchanged();
  fs.unlinkSync(localPath); // Compilation and review must use the exact imported snapshot.
  const { version } = await call('read_file', { path: 'main.tex' });
  await call('edit_draft', { path: 'main.tex', version, search: 'missing.pdf', replace: targetPath });
  await call('delete_file', { path: 'obsolete.tex' });
  const summary = { summary: '已导入插图并修复引用。' };
  await call('finish_task', summary, 'COMPILE_REQUIRED');
  if (!nativeTex) {
    await call('discard_task');
    unchanged();
    return t.diagnostic('Native TeX fixtures unavailable. Verified staged import and discard only.');
  }

  const build = await call('compile_and_preview');
  assert.equal(build.status, 'succeeded', JSON.stringify(build).slice(0, 700));
  assert.equal(build.engine, 'pdflatex');
  assert.equal(build.attempted, true);
  unchanged();
  const { state, proposal } = await call('finish_task', summary);
  assert.equal(state, 'review_ready');
  const review = 'changesets/' + proposal.id;
  const { changeset } = await api(review);
  assert.equal(changeset.manualOnly, true);
  assert.deepEqual(changeset.files.map(f => f.filePath).sort(), [targetPath, 'main.tex', 'obsolete.tex']);
  assert.ok(changeset.files.every(f => !f.applied && f.status === 'pending'));
  const job = await api('compile', {});
  assert.equal(job.reviewPreview, true);
  const preview = await api(job.pdfUrl);
  assert.equal(preview.subarray(0, 5).toString(), '%PDF-');
  unchanged();

  // The original PDF has been removed and the project copy is still awaiting approval.
  // A new task can compile this manuscript only if it inherits the staged attachment.
  const repair = { intent: 'repair', goal: '调整插图宽度' };
  const followup = await call('connect_task', repair);
  assert.equal((await call('read_file', { path: 'main.tex', view: 'project' })).content, paper);
  const draft = await call('read_file', { path: 'main.tex' });
  await call('edit_file', { path: 'main.tex', search: '3cm', replace: '4cm' });
  assert.equal(draft.content, revised);
  const files = (await call('list_files')).files;
  assert.ok(files.some(f => f.path === targetPath && f.staged));
  assert.ok(!files.some(f => f.path === 'obsolete.tex'));
  const recompiled = await call('compile_and_preview');
  assert.equal(recompiled.status, 'succeeded', JSON.stringify(recompiled).slice(0, 700));
  assert.equal(recompiled.attempted, true);
  unchanged();
  const next = await call('finish_task', { summary: '已调整插图宽度。' });
  assert.equal(next.state, 'review_ready');
  assert.equal(next.proposal.id, proposal.id);
  unchanged();

  const figure = await api(review + '/diff?' + new URLSearchParams({ file: targetPath }));
  assert.ok(figure.proposalRevision > changeset.proposalRevision);
  assert.equal(figure.fileReview, 'add');
  assert.equal(figure.afterBytes, pdf.length);
  const bytes = await api(review + '/preview?' + new URLSearchParams({ file: targetPath, side: 'after',
    revision: figure.proposalRevision, hash: figure.reviewedContentHash }));
  assert.ok(bytes.equals(pdf));
  const approval = { filePath: targetPath, expectedRevision: figure.proposalRevision, reviewedContentHash: figure.reviewedContentHash };
  await api(review + '/accept', { ...approval, expectedRevision: changeset.proposalRevision, confirmFile: true }, 409);
  await api(review + '/accept', approval, 409);
  unchanged();
  await api(review + '/accept', { ...approval, confirmFile: true });
  assert.ok(fs.readFileSync(target).equals(pdf));
  assert.equal(fs.readFileSync(main, 'utf8'), paper);
  assert.equal((await call('task_status')).state, 'review_ready');

  const removal = await api(review + '/diff?file=obsolete.tex');
  assert.equal(removal.fileReview, 'delete');
  await api(review + '/accept', { filePath: 'obsolete.tex', expectedRevision: removal.proposalRevision,
    reviewedContentHash: removal.reviewedContentHash, confirmDeletion: true });
  assert.equal(fs.existsSync(obsolete), false);
  const text = await api(review + '/diff?file=main.tex');
  const final = revised.replace('3cm', '4cm');
  assert.equal(text.before, paper);
  assert.equal(text.after, final);
  await api(review + '/accept', { filePath: 'main.tex', expectedRevision: text.proposalRevision,
    reviewedContentHash: text.reviewedContentHash });
  assert.equal(fs.readFileSync(main, 'utf8'), final);
  assert.ok(fs.readFileSync(target).equals(pdf));
  assert.equal((await call('task_status', { taskId: task.taskId })).state, 'accepted');
  assert.equal((await call('task_status', { taskId: followup.taskId })).state, 'accepted');
});
