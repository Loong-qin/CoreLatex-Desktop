import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
const pdfToText = path.join(runtime, 'poppler/Library/bin/pdftotext.exe');
const native = process.platform === 'win32' && [pdfToText, path.join(runtime, 'CoreLatex.Isolate.exe'),
  path.join(runtime, 'tex/bin/windows/pdflatex.exe')].every(file => fs.existsSync(file));

const saved = String.raw`\documentclass{article}
\pagestyle{empty}
\begin{document}
\ttfamily
\typeout{REVIEW-SAVED}SAVED\par
\IfFileExists{parts/extra.tex}{\input{parts/extra.tex}}{OMITTED\par}
\IfFileExists{retired.tex}{\input{retired.tex}}{REMOVED\par}
\IfFileExists{figures/panel.pdf}{\pdfximage{figures/panel.pdf}FIGURE\par}{NOIMAGE\par}
\input{chapter.tex}
ENDING\par
\end{document}`;
const revised = saved.replaceAll('SAVED', 'PROPOSED').replace('ENDING', 'SUGGESTION');

function rendered(bytes) {
  return execFileSync(pdfToText, ['-', '-'], { input: bytes, windowsHide: true, encoding: 'utf8', timeout: 10_000 })
    .trim().split(/\s+/).join(' ');
}

test('desktop compile uses the current review without approving it or publishing its artifacts', {
  skip: !native, timeout: 180_000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-review-compile-'));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_DATA_DIR = data;
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  const { desktopSession } = await import('../src/desktop.js');
  const { createApp } = await import('../src/index.js');
  const { submitMcpProposal } = await import('../src/services/desktopMcpProposals.js');
  const { createChangeset } = await import('../src/services/agent/changesets.js');
  const session = desktopSession();
  const app = createApp(session);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    app.locals.closeMcp?.();
    await new Promise(resolve => server.close(resolve));
    resetDb();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 4 });
  });
  await once(server, 'listening');
  const db = getDb();
  const { user } = session;
  const project = db.prepare(`INSERT INTO projects (name, owner_id, public_id, tex_version)
    VALUES ('Test', ?, 'review-test', 'system') RETURNING *`).get(user.id);
  const { lastInsertRowid: chatId } = db.prepare('INSERT INTO chats (user_id,project_id) VALUES (?,?)').run(user.id, project.id);
  const dir = projectDir(project.id);
  const file = name => path.join(dir, name);
  const read = name => fs.readFileSync(file(name), 'utf8');
  const original = { 'main.tex': saved, 'chapter.tex': 'ORIGINAL\\par', 'retired.tex': 'RETAINED\\par' };
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(original)) fs.writeFileSync(file(name), content);

  const base = `/api/projects/${project.public_id}/`;
  async function request(url, body) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + (url.startsWith('/') ? url : base + url), {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-CoreLatex-Window': session.key },
    });
    if (!response.ok) assert.fail(`${url}: ${response.status} ${await response.text()}`);
    return response;
  }
  const json = async (url, body) => (await request(url, body)).json();
  const pdf = async job => Buffer.from(await (await request(job.pdfUrl)).arrayBuffer());
  const log = async job => (await request(job.logUrl)).text();
  async function compile(preview, body = {}) {
    const job = await json('compile', body);
    assert.equal(job.status, 'success', JSON.stringify(job.errors));
    assert.equal(!!job.reviewPreview, preview);
    assert.equal(typeof job.jobId, preview ? 'string' : 'number');
    assert.equal(job.pdfJobId, job.jobId);
    return job;
  }
  async function decide(id, filePath, action) {
    const route = 'changesets/' + id;
    const diff = await json(route + '/diff?file=' + encodeURIComponent(filePath));
    await json(route + '/' + action, { filePath, expectedRevision: diff.proposalRevision,
      ...(action === 'accept' && { reviewedContentHash: diff.reviewedContentHash, confirmFile: diff.fileReview === 'add' }) });
  }

  async function checkLocation(job, filePath, line) {
    const jobId = job.pdfJobId;
    const source = new URLSearchParams({ file: filePath, jobId, line });
    const map = await json('synctex/map?' + source);
    assert.ok(map.lines.some(hit => hit.page === 1 && hit.line === line));
    const { page, x, y } = await json('synctex/code?' + source);
    const reverse = await json('synctex/pdf?' + new URLSearchParams({ page, x, y, jobId }));
    assert.equal(reverse.file, filePath);
    assert.equal(reverse.line, line);
  }

  const first = await compile(false);
  const published = await pdf(first);
  assert.equal(rendered(published), 'SAVED OMITTED RETAINED NOIMAGE ORIGINAL ENDING');
  await checkLocation(first, 'chapter.tex', 1);
  const history = await json('versions');
  assert.equal(history.versions.length, 1);
  const assertUnpublished = async () => {
    const output = await json('compile/output');
    assert.equal(output.pdfJobId, first.jobId);
    assert.deepEqual(await pdf(output), published);
    assert.deepEqual(await json('versions'), history);
    assert.deepEqual((await json('compile/jobs')).jobs.map(j => j.id), [first.jobId]);
    assert.match(await log(first), /REVIEW-SAVED/);
  };

  // Use the known-good PDF as an attachment. pdfTeX must open the actual decoded bytes.
  const { id } = submitMcpProposal({ project, user, grantId: 'test', taskId: 'revision', extended: true, files: [
    { path: 'main.tex', before: saved, after: revised },
    { path: 'parts/extra.tex', before: null, after: 'NEWPART\\par' },
    { path: 'figures/panel.pdf', before: null, after: published.toString('base64'), encoding: 'base64' },
    { path: 'retired.tex', before: original['retired.tex'], after: null },
  ] });
  const chapter = after => createChangeset({ projectId: project.id, chatId,
    files: [{ path: 'chapter.tex', before: original['chapter.tex'], after }] }).id;
  const nativeId = chapter('NATIVE\\par');
  const pending = await json('changesets');
  const draft = await compile(true);
  assert.equal(rendered(await pdf(draft)), 'PROPOSED NEWPART REMOVED FIGURE NATIVE SUGGESTION');
  assert.match(await log(draft), /REVIEW-PROPOSED/);
  await checkLocation(draft, 'parts/extra.tex', 1);
  assert.deepEqual(await json('changesets'), pending);
  for (const [name, content] of Object.entries(original)) assert.equal(read(name), content);
  for (const name of ['parts/extra.tex', 'figures/panel.pdf']) assert.equal(fs.existsSync(file(name)), false);
  await assertUnpublished();

  // Editing a highlighted block affects only this preview. The original proof
  // remains valid and the preceding PDF is still addressable by its own job.
  const snapshot = await json('review/base?file=main.tex&proposalId=' + id);
  const line = saved.split('\n').findIndex(s => s.startsWith('ENDING')) + 1;
  const edited = await compile(true, { reviewDrafts: [{ ...snapshot, filePath: 'main.tex',
    edits: [{ baseFrom: line, baseTo: line, docFrom: line, docTo: line, editedText: 'REWRITTEN\\par\n' }] }] });
  assert.equal(rendered(await pdf(edited)), 'PROPOSED NEWPART REMOVED FIGURE NATIVE REWRITTEN');
  assert.equal(rendered(await pdf(draft)), 'PROPOSED NEWPART REMOVED FIGURE NATIVE SUGGESTION');
  await checkLocation(draft, 'chapter.tex', 1);
  assert.deepEqual(await json('changesets'), pending);
  assert.equal(read('main.tex'), saved);

  // Keep one file and reject both an individual hunk and a whole-file deletion.
  const partial = await json('review/hunk', { ...snapshot, file: 'main.tex', action: 'revert',
    baseFrom: line, baseTo: line, docFrom: line, docTo: line });
  assert.equal(partial.pending, true);
  await decide(id, 'parts/extra.tex', 'accept');
  await decide(id, 'retired.tex', 'revert');
  const updated = await compile(true);
  assert.notEqual(updated.pdfJobId, draft.pdfJobId);
  assert.equal(rendered(await pdf(updated)), 'PROPOSED NEWPART RETAINED FIGURE NATIVE ENDING');
  assert.equal(read('main.tex'), saved);
  assert.equal(read('parts/extra.tex'), 'NEWPART\\par');
  await assertUnpublished();

  await decide(id, 'main.tex', 'accept');
  await decide(id, 'figures/panel.pdf', 'accept');
  await decide(nativeId, 'chapter.tex', 'revert');
  assert.equal(read('main.tex'), saved.replaceAll('SAVED', 'PROPOSED'));
  assert.deepEqual(fs.readFileSync(file('figures/panel.pdf')), published);
  assert.equal((await json('changesets')).changesets.length, 0);
  const accepted = await compile(false);
  assert.equal(rendered(await pdf(accepted)), 'PROPOSED NEWPART RETAINED FIGURE ORIGINAL ENDING');
  assert.equal((await json('compile/output')).pdfJobId, accepted.jobId);
  assert.equal((await json('versions')).versions.length, 2);

  // A broken, unapplied built-in proposal must surface its own diagnostics.
  chapter('\\typeout{REVIEW-BROKEN}\\invalidReviewCommand');
  const failed = await json('compile', {});
  assert.equal(failed.reviewPreview, true);
  assert.equal(failed.status, 'failed');
  assert.equal(typeof failed.jobId, 'string');
  assert.equal(failed.pdfJobId, null);
  assert.ok(failed.errors.length);
  assert.match(await log(failed), /REVIEW-BROKEN/);
  assert.equal(read('chapter.tex'), original['chapter.tex']);
  assert.equal((await json('compile/output')).pdfJobId, accepted.jobId);
  assert.equal((await json('versions')).versions.length, 2);
});
