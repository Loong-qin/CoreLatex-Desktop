import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DESKTOP, projectDir } from '../config.js';
import { getDb } from '../db.js';
import { HttpError } from '../util.js';

const RETAINED_BUILDS = 10;

function publishedRoot(root) {
  return path.join(root, '.build', 'published');
}

function saveArtifacts(builds, jobId, sourcePdf, diagnostics) {
  fs.mkdirSync(builds, { recursive: true });
  const stage = fs.mkdtempSync(path.join(builds, '.stage-'));
  try {
    if (diagnostics) {
      fs.writeFileSync(path.join(stage, 'compile.log'), diagnostics.log);
      fs.writeFileSync(path.join(stage, 'tex-version'), diagnostics.texVersion);
    }
    let synctexAvailable = false;
    if (sourcePdf) {
      fs.copyFileSync(sourcePdf, path.join(stage, 'document.pdf'), fs.constants.COPYFILE_FICLONE);
      const base = sourcePdf.slice(0, -4);
      const ext = ['.synctex.gz', '.synctex'].find(suffix => fs.existsSync(base + suffix));
      if (ext) fs.copyFileSync(base + ext, path.join(stage, 'document' + ext));
      synctexAvailable = !!ext;
    }
    fs.renameSync(stage, path.join(builds, String(jobId)));
    return synctexAvailable;
  } finally {
    if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
  }
}

export function publishBuild(root, jobId, sourcePdf) {
  return saveArtifacts(publishedRoot(root), jobId, sourcePdf);
}

// Review jobs must survive reuse of .preview by other compilers. Their opaque
// IDs never participate in the latest saved build, version or log queries.
export const reviewRoot = project => path.join(projectDir(project.id), '.build', 'reviews');
export const isReviewJob = id => DESKTOP && typeof id === 'string' && /^review-\d+-[0-9a-f-]{36}$/.test(id);

export function saveReviewBuild(project, { ok, pdfPath, texVersion }, log) {
  const builds = reviewRoot(project);
  const jobId = 'review-' + Date.now() + '-' + randomUUID();
  const synctexAvailable = saveArtifacts(builds, jobId, ok ? pdfPath : null, { log, texVersion });
  try {
    // A run of failed edits must not evict the last good preview.
    let successes = 0, failures = 0;
    for (const id of fs.readdirSync(builds).filter(isReviewJob).sort().reverse()) {
      const dir = path.join(builds, id);
      const count = fs.existsSync(path.join(dir, 'document.pdf')) ? ++successes : ++failures;
      if (count > 2 && id !== jobId) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (error) {
    console.warn('[compile] 无法清理旧审阅预览:', error.message);
  }
  return { jobId, synctexAvailable };
}

export function reviewArtifact(project, jobId, name) {
  if (!isReviewJob(jobId)) throw new HttpError(400, '编译编号无效');
  const file = path.join(reviewRoot(project), jobId, name);
  if (!fs.existsSync(file)) throw new HttpError(410, '审阅预览已过期，请重新编译');
  return file;
}

export function pruneBuilds(root) {
  const builds = publishedRoot(root);
  try {
    const entries = fs.readdirSync(builds);
    const ids = entries.filter(name => /^\d+$/.test(name))
      .sort((a, b) => Number(b) - Number(a));
    for (const name of [...ids.slice(RETAINED_BUILDS), ...entries.filter(name => name.startsWith('.stage-'))]) {
      fs.rmSync(path.join(builds, name), { recursive: true, force: true });
    }
  } catch (error) {
    console.warn('[compile] 无法清理旧构建产物:', error.message);
  }
}

export function findBuild(project, requestedJobId) {
  if (isReviewJob(requestedJobId)) {
    return { root: path.join(projectDir(project.id), '.preview'), queryRoot: reviewRoot(project), jobId: requestedJobId,
      pdf: reviewArtifact(project, requestedJobId, 'document.pdf'),
      texVersion: fs.readFileSync(reviewArtifact(project, requestedJobId, 'tex-version'), 'utf8') };
  }
  const legacy = requestedJobId === 'legacy';
  const explicit = requestedJobId !== undefined && !legacy;
  if (explicit && (typeof requestedJobId !== 'string' || !/^[1-9]\d*$/.test(requestedJobId)
      || !Number.isSafeInteger(Number(requestedJobId)))) throw new HttpError(400, '编译编号无效');
  const root = projectDir(project.id);
  const db = getDb();
  const jobs = db.prepare(explicit
    ? "SELECT id, tex_version, published_pdf FROM compile_jobs WHERE project_id = ? AND status = 'success' AND id = ?"
    : "SELECT id, tex_version, published_pdf FROM compile_jobs WHERE project_id = ? AND status = 'success' ORDER BY id DESC LIMIT 1");
  const job = explicit ? jobs.get(project.id, Number(requestedJobId)) : jobs.get(project.id);
  if (job?.published_pdf) {
    if (legacy) throw new HttpError(410, '此 PDF 的编译产物已过期，请刷新预览');
    const pdf = path.join(publishedRoot(root), String(job.id), 'document.pdf');
    if (fs.existsSync(pdf)) return { root, pdf, jobId: job.id, texVersion: job.tex_version };
    throw new HttpError(410, '此 PDF 的编译产物已过期，请重新编译');
  }
  if (explicit) throw new HttpError(404, '编译产物不存在');

  const base = path.basename(project.main_file || 'main.tex').replace(/\.tex$/i, '');
  const pdf = path.join(root, '.build', base + '.pdf');
  if (!fs.existsSync(pdf)) throw new HttpError(404, 'PDF 尚未生成，请先编译');
  return { root, pdf, jobId: 'legacy', texVersion: job?.tex_version || project.tex_version };
}
