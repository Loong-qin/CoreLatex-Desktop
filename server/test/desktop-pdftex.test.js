import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { latexPassLog, parseLatexLog } from '../src/services/latexLog.js';

const fontError = '!pdfTeX error: pdflatex.exe (file tcrm1000): Font tcrm1000 at 602 not found';
const warning = "Package natbib Warning: Citation `key' on page 1 undefined on input line 9.";

test('a fatal font error after the last page is distinct from citation warnings', () => {
  const transcript = ['(./main.tex', warning, '[24] (./main.aux))', fontError,
    ' ==> Fatal error occurred, no output PDF file produced!'].join('\r\n');
  const log = latexPassLog(transcript, { stdout: warning + '\n' + fontError, exitCode: 1 });
  const { errors, warnings } = parseLatexLog(log);
  assert.deepEqual(errors, [{ file: '', line: 0, message: fontError.slice(1) }]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].line, 9);
});

test('keep diagnostics from the terminal without duplicating the transcript', () => {
  const log = latexPassLog(warning, {
    stdout: warning + '\n[2]!pdfTeX error: pdflatex.exe (file ./figure.png): reading image file failed',
    stderr: 'xdvipdfmx:fatal: Cannot open output.pdf', exitCode: 1,
  });
  const { errors, warnings } = parseLatexLog(log);
  assert.equal(warnings.length, 1);
  assert.match(errors[0].message, /figure\.png.*reading image file failed/);
  assert.match(errors[1].message, /Cannot open output\.pdf/);
  assert.equal(latexPassLog(warning, { stdout: warning, stderr: 'note', exitCode: 0 }), warning);
  assert.equal(parseLatexLog('pdfTeX warning (dest): name{page.3} missing').errors.length, 0);
  assert.deepEqual(parseLatexLog('./a.tex:8: Undefined control sequence.').errors,
    [{ file: 'a.tex', line: 8, message: 'Undefined control sequence.' }]);
});

const runtime = process.env.CORELATEX_RUNTIME_DIR || fileURLToPath(new URL('../../desktop/.build/runtime', import.meta.url));
test('bundled pdfLaTeX embeds T1/TS1 fonts, resolves citations and protects the last good PDF', {
  skip: process.platform !== 'win32' || !fs.existsSync(path.join(runtime, 'CoreLatex.Isolate.exe')) ||
    !fs.existsSync(path.join(runtime, 'tex/bin/windows/pdflatex.exe')),
  timeout: 120_000,
}, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'CoreLatex 字体测试 '));
  process.env.CORELATEX_DESKTOP = '1';
  process.env.CORELATEX_RUNTIME_DIR = runtime;
  process.env.CORELATEX_DATA_DIR = data;
  const { desktopSession } = await import('../src/desktop.js');
  const { getDb, resetDb } = await import('../src/db.js');
  const { projectDir } = await import('../src/config.js');
  const { compileProject, previewCompileProject } = await import('../src/services/compile.js');
  const { findBuild } = await import('../src/services/buildArtifacts.js');
  t.after(() => {
    resetDb();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 });
  });
  const { user } = desktopSession();
  const db = getDb();
  db.prepare("INSERT INTO projects (name,owner_id,public_id,tex_version,compile_engine,main_file) VALUES ('Test',?,'paper','system','pdflatex','main.tex')").run(user.id);
  const project = db.prepare("SELECT * FROM projects WHERE public_id='paper'").get();
  const dir = projectDir(project.id);
  fs.mkdirSync(dir, { recursive: true });
  const source = ['\\documentclass{article}', '\\usepackage[T1]{fontenc}',
    '\\usepackage{graphicx,textcomp,manyfoot,natbib}', '\\begin{document}',
    '\\fontsize{10.04}{12}\\selectfont Test \\textbullet{} 30\\textdegree{} \\cite{k}.',
    '\\bibliographystyle{plainnat}\\bibliography{ref}', '\\end{document}'].join('\n');
  fs.writeFileSync(path.join(dir, 'main.tex'), source);
  fs.writeFileSync(path.join(dir, 'ref.bib'), '@book{k,author={Example},title={Paper},year={2025},publisher={Press}}');
  const good = await compileProject({ project, user });
  assert.equal(good.status, 'success', JSON.stringify(good.errors));
  assert.equal(good.synctexAvailable, true);
  assert.ok(!good.warnings.some(w => /undefined/i.test(w.message)));
  const build = path.join(dir, '.build/work');
  assert.match(fs.readFileSync(path.join(build, 'main.log'), 'utf8'), /sfrm1000\.pfb/);
  assert.match(fs.readFileSync(path.join(build, 'main.aux'), 'utf8'), /\\bibcite\{k\}/);
  const preview = await previewCompileProject({ project, user });
  assert.ok(preview.ok, JSON.stringify(preview.errors));
  assert.ok(!preview.warnings.some(w => /undefined/i.test(w.message)));
  // A staged deletion must be absent (not empty) in the compiler snapshot,
  // while the project and its last successful build remain unchanged.
  const obsolete = path.join(dir, 'obsolete.tex');
  fs.writeFileSync(obsolete, 'original');
  const deletionPreview = await previewCompileProject({ project, user, staged: [
    { path: 'main.tex', before: source, after: source.replace('Test', '\\IfFileExists{obsolete.tex}{\\unexpectedfile}{Test}') },
    { path: 'obsolete.tex', before: 'original', after: null },
  ] });
  assert.ok(deletionPreview.ok, JSON.stringify(deletionPreview.errors));
  assert.equal(fs.readFileSync(obsolete, 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(dir, 'main.tex'), 'utf8'), source);
  assert.equal(findBuild(project).jobId, good.jobId);
  fs.writeFileSync(path.join(dir, 'bad.png'), 'not a PNG');
  fs.writeFileSync(path.join(dir, 'main.tex'), source.replace('Test', '\\includegraphics{bad.png}'));
  const failed = await compileProject({ project, user });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.pdfJobId, null);
  assert.match(failed.errors[0].message, /bad\.png.*(?:reading image file failed|libpng: internal error)/);
  assert.equal(findBuild(project).jobId, good.jobId);
});
