import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runProcess } from './process.js';
import { desktop, texEngines, prepareDesktopTexAccess } from './desktopToolchain.js';
import { childPathBytes } from './rawPaths.js';
import { projectDir } from '../config.js';
import { getDb } from '../db.js';
import { HttpError, safeJoin } from '../util.js';
import { assertCompileQuota, recordCompileSeconds } from '../quotas.js';
import { latexPassLog, parseLatexLog } from './latexLog.js';
import { flushProjectRooms } from '../collab.js';
import { createCompileLease, startCompileLease, finishCompileLease } from './maintenance.js';

import { resolveTexRuntime } from './texRuntimes.js';
import { assertRuntimeReady } from './runtimeEnvironment.js';
import { publishBuild, pruneBuilds, reviewRoot, saveReviewBuild } from './buildArtifacts.js';
import { createSnapshot } from './versions.js';
import { captureCompilationInputs, compilationInputBoundary, readCompilationRecorder, bibliographyEnvironment } from './compileInputs.js';

const ENGINES = new Set(texEngines);
const PASS_TIMEOUT_MS = 120 * 1000;
const MAX_PASSES = 3;
const WORK_DIRECTORY = '.build/work';

// 每项目串行编译队列：projectId -> Promise
const queues = new Map();

function enqueueCompile({ project, user, kind, signal }, work) {
  signal?.throwIfAborted();
  assertRuntimeReady({ allowIndependentInstall: true });
  const db = getDb();
  const lease = createCompileLease(db, { projectId: project.id, userId: user.id, kind });
  const prev = queues.get(project.id) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    signal?.throwIfAborted();
    startCompileLease(db, lease);
    return work();
  }).finally(() => finishCompileLease(db, lease));
  queues.set(project.id, next);
  const done = () => { if (queues.get(project.id) === next) queues.delete(project.id); };
  next.then(done, done);
  // The lease follows real execution/cleanup, not this caller's abort race.
  return waitForQueue(next, signal);
}

// Keep the compile lease until the saved project has been versioned. Isolated
// editor previews never become project versions or published jobs.
export function compileSavedProject({ project, user, engine, texVersion, beforeCompile, prepareReview }) {
  return compileProject({ project, user, engine, texVersion, beforeCompile, prepareReview,
    afterCompile: async completed => {
      if (completed.reviewPreview || completed.status !== 'success') return;
      try {
        await createSnapshot({ project, user, message: '自动快照（编译）', skipIfUnchanged: true });
      } catch (err) {
        console.error(`[versions] 自动快照失败 (project ${project.id}): ${err.message}`);
      }
    },
  });
}

export function compileProject({ project, user, engine, texVersion, snapshotPdf = false, signal, beforeCompile, afterCompile, prepareReview } = {}) {
  return enqueueCompile({ project, user, kind: 'compile', signal }, async () => {
    beforeCompile?.();
    const { result, log, preview, runtime } = await executeCompile({ project, user, engine, texVersion, signal, captureInputs: snapshotPdf, prepareReview });
    let output;
    if (preview) {
      // SyncTeX reads the archived result with a separate, read-only identity.
      // Grant it before saving, as the first inherited ACL changes file ctimes.
      if (desktop && result.ok) {
        const dir = reviewRoot(project);
        fs.mkdirSync(dir, { recursive: true });
        await prepareDesktopTexAccess(runtime, result.engine, dir, undefined, signal);
      }
      preview.assertCurrent();
      const { jobId, synctexAvailable } = saveReviewBuild(project, result, log);
      output = { ...compileResult(project, result, jobId, synctexAvailable), reviewPreview: true };
    } else {
      output = publishCompile(project, user, result, log);
    }
    if (snapshotPdf && output.status === 'success') output = snapshotCompilePdf(output, result.pdfPath);
    if (afterCompile) await afterCompile(output);
    return output;
  });
}

// Cancellation releases the caller immediately without releasing this project's queue early.
function waitForQueue(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason || new DOMException('Operation cancelled', 'AbortError'));
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

// ---------- 变更集预览编译：基线 + 暂存修改 的隔离副本 ----------

/** 独立复制项目树；可用时使用写时复制，预览写入不会改动正式文件。 */
function copyPreviewTree(src, dest, publicOnly) {
  fs.mkdirSync(dest, { recursive: true });
  let files = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true, encoding: 'buffer' })) {
    if (publicOnly && (entry.name[0] === 46 || entry.name.toString().toLowerCase() === '_workspace')) continue;
    if (['.build', '.preview', '.versions', '.git'].includes(entry.name.toString())) continue;
    const s = childPathBytes(src, entry.name);
    const d = childPathBytes(dest, entry.name);
    if (entry.isDirectory()) files += copyPreviewTree(s, d, publicOnly);
    else if (entry.isFile()) {
      fs.copyFileSync(s, d, fs.constants.COPYFILE_FICLONE);
      files += 1;
    }
  }
  return files;
}

/**
 * 变更集预览编译：把项目独立复制到隔离副本 .preview/，将暂存修改（staged:
 * [{path, after}]，after 为完整新内容）覆盖到副本后编译——正式文件与正式
 * 编译产物（.build/）均不受影响，智能体中途即可看到「改完后的真实效果」。
 * 与正式编译共用每项目串行队列，避免并发 latex 进程。
 */
export function previewCompileProject({ project, user, engine, texVersion, staged = [], snapshotPdf = false, signal, afterCompile, fromMainDirectory = false, publicOnly = false, beforeCompile } = {}) {
  return enqueueCompile({ project, user, kind: 'preview', signal }, async () => {
    beforeCompile?.();
    const { result } = await executeCompile({ project, user, engine, texVersion, signal, captureInputs: snapshotPdf,
      preview: { staged, fromMainDirectory, publicOnly } });
    const output = snapshotPdf && result.ok ? snapshotCompilePdf(result, result.pdfPath) : result;
    if (afterCompile) await afterCompile(output);
    return output;
  });
}

// 在编译队列释放前固定 PDF；异步转图期间后续编译可安全更新 .build/.preview。
// 调用方在使用后负责删除 snapshotDir，包括错误分支。
function snapshotCompilePdf(result, source) {
  const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corelatex-pdf-preview-'));
  try {
    const pdfPath = path.join(snapshotDir, 'document.pdf');
    fs.copyFileSync(source, pdfPath);
    return { ...result, pdfPath, snapshotDir };
  } catch (error) {
    fs.rmSync(snapshotDir, { recursive: true, force: true });
    error.compileEvidence = { status: 'succeeded', attempted: true, stage: 'preview', previewStatus: 'failed',
      code: 'PDF_SNAPSHOT_ERROR', retryable: true, message: 'PDF 编译成功，但保存预览快照失败：' + error.message };
    throw error;
  }
}

async function startInputCapture(buildDir, base, signal, runtime, engine, cwd) {
  if (desktop) await prepareDesktopTexAccess(runtime, engine, cwd, buildDir, signal);
  return { recorderPath: path.join(buildDir, base + '.fls'), recorders: [],
    startedAt: await compilationInputBoundary(buildDir, { signal }) };
}

function preparePreview(dir, signal, { staged, publicOnly }) {
  const shadow = path.join(dir, '.preview');
  const copyFromScratch = () => {
    signal?.throwIfAborted();
    fs.rmSync(shadow, { recursive: true, force: true });
    copyPreviewTree(Buffer.from(dir), Buffer.from(shadow), publicOnly);
  };
  try { copyFromScratch(); }
  catch (error) {
    // Workspace jobs may rename temporary files while we copy them. Re-scan
    // once from a clean shadow; a persistent error still reaches the caller.
    const workspace = path.join(dir, '_workspace');
    const source = Buffer.isBuffer(error.path) ? error.path.toString() : error.path;
    if (!['ENOENT', 'ENOTDIR'].includes(error.code) || typeof source !== 'string' ||
        (source !== workspace && !source.startsWith(workspace + path.sep))) throw error;
    copyFromScratch();
  }

  // 应用暂存修改，仅写入独立预览副本
  for (const item of staged) {
    const rel = String(item.path || '').replace(/\\/g, '/');
    if (!rel || rel.split('/').includes('..') || path.isAbsolute(rel)) continue;
    const target = path.join(shadow, rel);
    if (target !== shadow && !target.startsWith(shadow + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(target, { force: true });
    // Deletion is previewed only in this isolated tree. An empty file would
    // still satisfy TeX's file-existence checks and hide a broken dependency.
    if (item.after === null) continue;
    fs.writeFileSync(target, Buffer.from(item.after ?? '', item.encoding === 'base64' ? 'base64' : 'utf8'));
  }

  return { compileRoot: shadow, stagedPaths: staged.map(item => item.path) };
}

// 只有正式编译复用上次的辅助文件，预览目录每次都重新创建。
function prepareSavedBuild(buildDir, base, eng, runtime, mainFile) {
  if (desktop) {
    const stamp = path.join(buildDir, '.compiler');
    const signature = JSON.stringify([eng, runtime.version, runtime.detectedVersion, mainFile, runtime.revision]);
    if (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== signature) {
      for (const ext of ['.aux','.toc','.bbl','.blg','.out','.lof','.lot','.bcf','.run.xml','.nav','.snm','.vrb','.fls']) {
        fs.rmSync(path.join(buildDir, base + ext), { force: true });
      }
      fs.rmSync(stamp, { force: true });
      fs.writeFileSync(stamp, signature, { flag: 'wx' });
    }
  }
  // Only clear generated bibliography files. A hand-supplied .bbl in the
  // source tree must remain available and must not be shadowed by a prior job.
  for (const ext of ['.bbl', '.blg']) fs.rmSync(path.join(buildDir, base + ext), { force: true });
}

async function executeCompile({ project, user, engine, texVersion, signal, captureInputs, preview, prepareReview }) {
  signal?.throwIfAborted();
  if (engine !== undefined && engine !== null && engine !== '' && !ENGINES.has(engine)) {
    throw new HttpError(400, '不支持的编译引擎');
  }
  assertCompileQuota(user);
  const runtime = resolveTexRuntime(texVersion || project.tex_version || 'system');
  try {
    flushProjectRooms(project.id, { strict: true });
  } catch (error) {
    console.error(`[compile] 保存协作内容失败 (project ${project.id}): ${error.message}`);
    throw new HttpError(409, '协作内容尚未保存，请稍后重新编译');
  }

  // Resolve editor reviews after the queue and flush, immediately before copying.
  if (prepareReview) preview = prepareReview();
  const dir = projectDir(project.id);
  const { compileRoot, stagedPaths } = preview ? preparePreview(dir, signal, preview) : { compileRoot: dir };
  const eng = engine || (ENGINES.has(project.compile_engine) ? project.compile_engine : 'pdflatex');
  const mainFile = project.main_file || 'main.tex';
  const base = path.basename(mainFile).replace(/\.tex$/i, '');
  // A workspace document can refer to files alongside its entry point.
  const texDir = preview?.fromMainDirectory ? path.dirname(path.join(compileRoot, mainFile)) : compileRoot;
  const texFile = preview?.fromMainDirectory ? './' + path.basename(mainFile) : mainFile;
  const outputDirectory = preview ? '.build' : WORK_DIRECTORY;
  const buildDir = path.join(texDir, outputDirectory);
  fs.mkdirSync(buildDir, { recursive: true });
  if (!preview) prepareSavedBuild(buildDir, base, eng, runtime, mainFile);
  for (const ext of ['.pdf', '.log', '.synctex.gz', '.synctex']) {
    try { fs.rmSync(path.join(buildDir, base + ext), { force: true }); } catch {}
  }

  const hasBib = await prepareBuildInputs(texDir, buildDir, signal);
  const inputCapture = captureInputs ? await startInputCapture(buildDir, base, signal, runtime, eng, texDir) : null;
  const startedAt = Date.now();
  let bibtexRan = false;
  let log = '';
  let spawnError = null;
  let compileEvidence;

  let durationMs = 0;
  // Cancellation throws from runTex/runBibtex. Settle time once on every exit;
  // cancellation still propagates and never becomes a successful compilation.
  try {
    for (let pass = 1; pass <= MAX_PASSES; pass++) {
      const run = await runTex(eng, texFile, texDir, signal, runtime, outputDirectory, inputCapture);
      if (run.spawnError) spawnError = run.spawnError;
      if (run.compileEvidence) compileEvidence = run.compileEvidence;
      log = latexPassLog(readLog(buildDir, base), run);
      if (spawnError) break;
      if (pass >= MAX_PASSES) break;
      const needRerun = /Rerun to get|Rerun LaTeX/i.test(log);
      const citationUndef = /Citation[^\n]*undefined|undefined citations/i.test(log);
      if (!bibtexRan && needsBibtex(buildDir, base, texDir, citationUndef && hasBib)) {
        bibtexRan = true;
        spawnError = await runBibtex(base, buildDir, texDir, signal, runtime);
        if (spawnError) break;
        continue;
      }
      if (needRerun || (citationUndef && hasBib) || bibtexRan) continue;
      break;
    }

  } finally {
    durationMs = Date.now() - startedAt;
    recordCompileSeconds(user.id, durationMs / 1000);
  }

  const { errors, warnings } = parseLatexLog(log, compileRoot);
  if (spawnError && !errors.length) {
    errors.push({ file: '', line: 0, message: `编译失败: ${spawnError}` });
  }
  if (desktop && spawnError && !log.includes(spawnError)) log += '\n' + spawnError;
  const pdfPath = path.join(buildDir, base + '.pdf');
  const ok = fs.existsSync(pdfPath) && errors.length === 0;
  const inputManifest = inputCapture && ok ? await captureCompilationInputs({ ...inputCapture,
    compileRoot, sourceRoot: dir, stagedPaths, buildDir, signal, engine: eng, bibtexRan,
    unrecordedInputs: !inputCapture.startedAt,
    bibliographyLogPath: path.join(buildDir, base + '.blg'), runtime }) : undefined;
  const result = { ok, pdfPath, buildDir, base, engine: eng, texVersion: runtime.version, durationMs, errors, warnings, compileEvidence, inputManifest };
  return { result, log, preview, runtime };
}

function publishCompile(project, user, result, log) {
  const { ok, pdfPath, engine, texVersion, durationMs, errors } = result;
  const dir = projectDir(project.id);
  let synctexAvailable = false;
  let status = ok ? 'success' : 'failed';
  const db = getDb();
  const info = db
    .prepare('INSERT INTO compile_jobs (project_id, user_id, engine, status, duration_ms, tex_version, log_path) VALUES (?,?,?,?,?,?,NULL)')
    .run(project.id, user.id, engine, 'failed', durationMs, texVersion);
  const jobId = Number(info.lastInsertRowid);
  try {
    const rel = `.build/compile-${jobId}.log`;
    fs.writeFileSync(path.join(dir, rel), log);
    db.prepare('UPDATE compile_jobs SET log_path = ? WHERE id = ?').run(rel, jobId);
  } catch {}

  if (status === 'success') {
    try {
      synctexAvailable = publishBuild(dir, jobId, pdfPath);
    } catch (error) {
      console.error(`[compile] 无法发布构建产物 (job ${jobId}): ${error.message}`);
      errors.push({ file: '', line: 0, message: '保存 PDF 和 SyncTeX 构建产物失败，请重新编译' });
      status = 'failed';
    }
    if (status === 'success') {
      db.prepare("UPDATE compile_jobs SET status = 'success', published_pdf = 1 WHERE id = ?").run(jobId);
      pruneBuilds(dir);
    }
  }

  return compileResult(project, result, jobId, synctexAvailable, status);
}

function compileResult(project, result, jobId, synctexAvailable, status = result.ok ? 'success' : 'failed') {
  const { engine, texVersion, compileEvidence, inputManifest, durationMs, errors, warnings } = result;
  return {
    jobId,
    engine,
    texVersion,
    compileEvidence,
    inputManifest,
    status,
    durationMs,
    errors,
    warnings,
    // 对外 URL 用 public_id:数字编号已不再作为项目访问标识(前端/网关按哈希解析)
    pdfUrl: status === 'success' ? `/api/projects/${project.public_id}/pdf?jobId=${jobId}` : '',
    pdfJobId: status === 'success' ? jobId : null,
    logUrl: `/api/projects/${project.public_id}/log?jobId=${jobId}`,
    synctexAvailable: status === 'success' && synctexAvailable,
  };
}

/** One pass; the process group is cancelled together with the owning agent. */
async function runTex(engine, mainFile, cwd, signal, runtime, outputDirectory, inputCapture) {
  signal?.throwIfAborted();
  try {
    if (inputCapture) {
      try { fs.rmSync(inputCapture.recorderPath, { force: true }); }
      catch { inputCapture.recorders.push({ recorded: true, reason: 'recorder-unreadable' }); }
    }
    const result = await runProcess(path.join(runtime.binDir, engine), [
      '-interaction=nonstopmode', '-file-line-error', '-synctex=1',
      '-no-shell-escape', ...(inputCapture ? ['-recorder'] : []), `-output-directory=${outputDirectory}`,
      desktop ? './' + mainFile.replaceAll('\\', '/').replace(/^\.\//, '') : mainFile,
    ], { cwd, signal, env: runtime.env, timeoutMs: PASS_TIMEOUT_MS,
      sourceDir: cwd, outputDir: path.resolve(cwd, outputDirectory) });
    if (inputCapture) inputCapture.recorders.push(readCompilationRecorder(inputCapture.recorderPath, cwd, inputCapture.startedAt));
    return {
      stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode,
      spawnError: result.timedOut ? '编译超时，已强制终止'
        : desktop && [0xc0000374, 0xc0000005].includes(result.exitCode >>> 0)
          ? engine + ' 在 Windows 中异常退出（0x' + (result.exitCode >>> 0).toString(16).toUpperCase()
            + '）。请在「编译器」中切换' + (runtime.managed ? '到 TeX Live 2025' : '引擎或 TeX Live 版本') + '后重新编译。'
        : result.exitCode !== 0 ? result.stderr.trim().slice(0, 500) || '编译进程异常退出（' + result.exitCode + '）' : null,
    };
  } catch (error) {
    signal?.throwIfAborted();
    return { stderr: '编译引擎启动失败: ' + error.message, exitCode: 1, spawnError: error.message,
      compileEvidence: { status: 'unavailable', attempted: false, stage: 'compile', code: 'COMPILER_UNAVAILABLE', retryable: false, message: '编译引擎无法启动：' + error.message } };
  }
}

async function runBibtex(base, buildDir, projectRoot, signal, runtime) {
  signal?.throwIfAborted();
  try {
    const result = await runProcess(path.join(runtime.binDir, 'bibtex'), [base], {
      cwd: buildDir, sourceDir: projectRoot, outputDir: buildDir, signal, timeoutMs: 60000,
      env: bibliographyEnvironment(runtime, projectRoot, buildDir),
    });
    if (result.timedOut) return 'BibTeX 运行超时';
    if (result.exitCode === 0 && fs.existsSync(path.join(buildDir, base + '.bbl'))) return null;
    const diagnostic = (result.stderr + '\n' + result.stdout).split(/\r?\n/)
      .find(line => /couldn't open|error|^I found no|^I'm skipping/i.test(line));
    return 'BibTeX 编译失败' + (diagnostic ? '：' + diagnostic.slice(0, 500) : '（未生成有效的参考文献）');
  } catch (error) {
    signal?.throwIfAborted();
    return 'BibTeX 启动失败：' + error.message;
  }
}

function readLog(buildDir, base) {
  try {
    return fs.readFileSync(path.join(buildDir, base + '.log'), 'utf8');
  } catch {
    return '';
  }
}

// A previous .aux may already resolve every citation, and \nocite{*} need
// never produce an undefined-citation warning. Follow only the auxiliary
// files referenced by this job, including those written by \include.
function needsBibtex(buildDir, base, sourceDir, fallback) {
  const manual = fs.existsSync(path.join(sourceDir, base + '.bbl'));
  const pending = [base + '.aux'], seen = new Set();
  let style = false, database = false, citation = false, remaining = 8 * 1024 * 1024;
  while (pending.length && seen.size < 1000) {
    const name = pending.pop();
    try {
      const file = safeJoin(buildDir, name);
      if (seen.has(file)) continue;
      seen.add(file);
      if (path.relative(file, fs.realpathSync.native(file))) continue;
      const stat = fs.statSync(file);
      if (!stat.isFile() || (remaining -= stat.size) < 0) break;
      const text = fs.readFileSync(file, 'utf8');
      // A normal .aux without BibTeX directives may simply be using
      // thebibliography. Only fall back to the log for engines without .aux.
      fallback = false;
      for (const [, command, value] of text.matchAll(/^\\(bibstyle|bibdata|citation|@input)\{([^}\r\n]+)\}/gm)) {
        if (command === '@input' && /\.aux$/i.test(value)) pending.push(value);
        if (command === 'citation') citation = true;
        if (command === 'bibstyle') style = true;
        if (command === 'bibdata') {
          database ||= !manual || value.split(',').some(entry => {
            const bib = entry.trim().replace(/\.bib$/i, '') + '.bib';
            return fs.existsSync(safeJoin(sourceDir, bib));
          });
        }
        if (style && database && citation) return true;
      }
    } catch { /* Missing child .aux files are normal with \includeonly. */ }
  }
  return !manual && fallback;
}

async function prepareBuildInputs(dir, buildDir, signal) {
  const stack = [[Buffer.from(dir), Buffer.from(buildDir)]];
  let hasBib = false;
  while (stack.length) {
    signal?.throwIfAborted();
    const [cur, output] = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(cur, { withFileTypes: true, encoding: 'buffer' }); } catch { continue; }
    // TeX writes \include{chapters/part} to chapters/part.aux but does not
    // create its parent in the output directory on a clean build.
    let needsDirectory = false;
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name[0] === 0x2e) continue;
        stack.push([childPathBytes(cur, e.name), childPathBytes(output, e.name)]);
      } else if (e.isFile()) {
        const name = e.name.toString();
        hasBib ||= /\.bib$/i.test(name);
        needsDirectory ||= /\.tex$/i.test(name);
      }
    }
    if (needsDirectory && !fs.existsSync(output)) await fs.promises.mkdir(output, { recursive: true });
  }
  return hasBib;
}
