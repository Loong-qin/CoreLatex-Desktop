import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import assets from '../src/services/desktopAssets.json' with { type: 'json' };

// Run with native Windows Node 24 after building the optional assets. The
// staged desktop runtime and the user's profile are never used in this test.
const desktop = fileURLToPath(new URL('../../desktop/', import.meta.url));
const inputs = new Map([
  ['v2025.02', path.join(desktop, '.cache', 'TinyTeX-2024.zip')],
  ['v2026.02', path.join(desktop, '.cache', 'TinyTeX-v2026.02.zip')],
  ['v2026.12.04', process.env.CORELATEX_TEST_TEX_2026 || path.join(desktop, '.cache', 'TinyTeX-2026.zip')],
]);
const files = new Map();
for (const [tag, file] of inputs) {
  files.set('https://github.com/rstudio/tinytex-releases/releases/download/' + tag + '/TinyTeX-' + tag + '.zip', file);
}
for (const { tag, name } of Object.values(assets)) {
  files.set('https://github.com/Loong-qin/CoreLatex-Desktop/releases/download/' + tag + '/' + name,
    path.join(desktop, 'out', name));
}
const missing = [...files.values()].filter(file => !fs.existsSync(file));

test('Windows desktop installs optional tools in a fresh profile and uses the real isolation broker', {
  skip: process.platform !== 'win32' || (missing.length && !process.env.CORELATEX_TEST_TEX_2026
    ? 'Build optional Windows assets and cache all three TinyTeX releases first' : false),
  timeout: 900_000,
}, async t => {
  assert.deepEqual(missing, [], 'Missing offline installation fixtures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'CL 工具-'));
  const runtime = path.join(root, 'runtime');
  const data = path.join(root, 'data');
  const tmp = path.join(root, 'temp');
  fs.mkdirSync(runtime);
  fs.mkdirSync(tmp);
  const env = { CORELATEX_DESKTOP: '1', CORELATEX_DATA_DIR: data, CORELATEX_RUNTIME_DIR: runtime, TEMP: tmp, TMP: tmp };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let resetDb;
  t.after(() => {
    resetDb?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const broker = path.join(runtime, 'CoreLatex.Isolate.exe');
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/codepage:65001', '/out:' + broker, 'Isolate.cs'],
    { cwd: desktop, windowsHide: true });
  execFileSync(broker, ['--prepare'], { windowsHide: true });
  // Only the transport is stubbed. Digest verification, extraction, staging,
  // package indexing, compiler execution and preview rendering run normally.
  t.mock.method(globalThis, 'fetch', async url => {
    const file = files.get(String(url));
    assert.ok(file, 'Unexpected download ' + url);
    return new Response(fs.createReadStream(file));
  });
  const { desktopSession } = await import('../src/desktop.js');
  const dbModule = await import('../src/db.js');
  resetDb = dbModule.resetDb;
  const { DATA_DIR, projectDir } = await import('../src/config.js');
  assert.equal(DATA_DIR, data);
  const { user } = desktopSession();
  const db = dbModule.getDb();
  const { startTool, toolState } = await import('../src/services/desktopTools.js');
  const { installDesktopTex, downloadState } = await import('../src/services/desktopTexInstall.js');
  const { listTexRuntimes, resolveTexRuntime } = await import('../src/services/texRuntimes.js');
  const { compileProject } = await import('../src/services/compile.js');
  const { findBuild } = await import('../src/services/buildArtifacts.js');
  const { runDesktopPython } = await import('../src/services/desktopScripts.js');
  const { runProcess } = await import('../src/services/process.js');
  const initial = listTexRuntimes();
  assert.deepEqual(initial.versions.map(item => item.version), ['2024', 'system', '2026']);
  assert.ok(initial.versions.every(item => item.downloadable && !item.installed));
  for (const name of ['python', 'poppler']) {
    await t.test('install ' + name, async () => {
      assert.equal(toolState(name).state, 'idle');
      assert.equal(startTool(name).state, 'downloading');
      const deadline = Date.now() + 180_000;
      while (['downloading', 'extracting'].includes(toolState(name).state) && Date.now() < deadline) await delay(100);
      const result = toolState(name);
      assert.equal(result.state, 'ready', result.error);
      assert.equal(result.received, assets[name].bytes);
      assert.equal(listTexRuntimes().desktop[name], true);
    });
  }
  await t.test('isolated Python imports NumPy and computes an array sum', async () => {
    const work = fs.mkdtempSync(path.join(root, 'scripts-'));
    const result = await runDesktopPython({ root: work, command: 'python -c "import numpy as np; print(np.arange(10).sum())"' });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout.trim(), '45');
  });
  let pdf;
  for (const version of ['2024', 'system', '2026']) {
    const year = version === 'system' ? '2025' : version;
    await t.test('TeX Live ' + year, async suite => {
      assert.equal(downloadState(version).state, 'idle');
      assert.equal((await installDesktopTex(version)).changed, true);
      assert.equal((await installDesktopTex(version)).changed, false);
      assert.equal(downloadState(version).state, 'ready');
      const selected = resolveTexRuntime(year);
      assert.equal(selected.detectedVersion, year);
      assert.equal(selected.binDir, path.join(data, 'runtime', 'texlive', year, 'bin', 'windows'));
      const { lastInsertRowid } = db.prepare("INSERT INTO projects (name,owner_id,public_id,tex_version,main_file) VALUES (?,?,?,?,'main.tex')")
        .run('Test ' + year, user.id, 'paper' + year, version);
      const project = db.prepare('SELECT * FROM projects WHERE id=?').get(lastInsertRowid);
      const dir = projectDir(project.id);
      fs.mkdirSync(dir, { recursive: true });
      const build = path.join(dir, '.build/work');
      const compile = async (engine, source) => {
        fs.writeFileSync(path.join(dir, 'main.tex'), source);
        const result = await compileProject({ project, user, engine });
        const log = fs.readFileSync(path.join(dir, '.build/compile-' + result.jobId + '.log'), 'utf8');
        assert.equal(result.status, 'success', JSON.stringify(result.errors) + '\n' + log.slice(-2200));
        assert.equal(result.texVersion, version);
        assert.equal(result.synctexAvailable, true);
        assert.match(log, new RegExp('TeX Live ' + year));
        const published = findBuild(project);
        assert.equal(published.jobId, result.jobId);
        assert.equal(fs.readFileSync(published.pdf).subarray(0, 5).toString(), '%PDF-');
        pdf ||= published.pdf;
        return { log, warnings: result.warnings };
      };
      await suite.test('pdfLaTeX and BibTeX resolve citations and embed scalable T1/TS1 fonts', async () => {
        fs.writeFileSync(path.join(dir, 'ref.bib'), '@book{k,author={Example},title={Paper},year={2024},publisher={Press}}');
        const { log, warnings } = await compile('pdflatex', [
          '\\documentclass{article}', '\\usepackage[T1]{fontenc}', '\\usepackage{textcomp,manyfoot,natbib}',
          '\\begin{document}', '\\fontsize{10.04}{12}\\selectfont Test \\textbullet{} 30\\textdegree{} \\cite{k}.',
          '\\bibliographystyle{plainnat}\\bibliography{ref}', '\\end{document}',
        ].join('\n'));
        assert.match(log, /sfrm1000\.pfb/);
        assert.match(log, /manyfoot\.sty/);
        assert.match(fs.readFileSync(path.join(build, 'main.aux'), 'utf8'), /\\bibcite\{k\}/);
        assert.ok(!warnings.some(w => /undefined/i.test(w.message)));
      });
      await suite.test('XeLaTeX renders Chinese using the supplied fonts', async () => {
        const { log } = await compile('xelatex',
          '\\documentclass[fontset=yinshui]{ctexart}\n\\begin{document}中文排版测试。\\end{document}');
        assert.doesNotMatch(log, /Missing character:/);
      });
      await suite.test('LuaLaTeX typesets an article', async () => {
        const { log } = await compile('lualatex', '\\documentclass{article}\n\\begin{document}LuaLaTeX sample.\\end{document}');
        assert.doesNotMatch(log, /Missing character:|font nullfont|luaotfload .*FATAL ERROR/);
        assert.match(log.replace(/\r?\n/g, ''), /lmroman10-regular\.otf/i);
      });
    });
  }
  await t.test('Poppler reads and rasterizes the published PDF', async () => {
    assert.ok(pdf);
    const dir = fs.mkdtempSync(path.join(tmp, 'corelatex-pdf-preview-'));
    const source = path.join(dir, 'document.pdf');
    const image = path.join(dir, 'preview');
    fs.copyFileSync(pdf, source);
    const opts = { sourceDir: dir, outputDir: dir };
    const info = await runProcess('pdfinfo', [source], opts);
    assert.equal(info.exitCode, 0, info.stderr);
    assert.match(info.stdout, /Pages:\s+1\b/);
    const render = await runProcess('pdftoppm', ['-png', '-singlefile', '-scale-to', '300', source, image], opts);
    assert.equal(render.exitCode, 0, render.stderr);
    assert.equal(fs.readFileSync(image + '.png').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  });
});
