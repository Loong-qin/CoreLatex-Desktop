import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { PROJECTS_DIR, projectDir } from '../config.js';
import { getDb } from '../db.js';
import { flushProjectRooms } from '../collab.js';
import { HttpError } from '../util.js';
import { findBuild } from './buildArtifacts.js';
import { readExportEntries, sameExportFile, writeProjectZip } from './projectArchive.js';
import { texYear } from './desktopTexCatalog.js';
import { McpError } from './desktopMcpError.js';

function safeTitle(name) {
  // Leave room for the preview label, a collision suffix and the extension.
  const clean = String(name || '').normalize('NFC').replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_');
  let title = '';
  for (const ch of clean) {
    if (Buffer.byteLength(title + ch) > 200 || title.length + ch.length > 120) break;
    title += ch;
  }
  title = title.replace(/^[\s.]+|[\s.]+$/gu, '') || 'CoreLatex';
  if (/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(title)) title = '_' + title;
  return title;
}

function checkDirectory(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || path.relative(dir, fs.realpathSync.native(dir)))
    throw new McpError('INVALID_PATH', '导出需要真实目录，不能使用链接或目录联接。');
}

function downloadsDirectory() {
  // The desktop host supplies the Windows known folder. No tool argument
  // selects a directory or filename, even when the project title is a path.
  const dir = process.env.CORELATEX_DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads');
  if (!path.isAbsolute(dir)) throw new McpError('INVALID_PATH', '无法定位系统下载目录。');
  const relative = path.relative(PROJECTS_DIR, dir);
  if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..')
    throw new McpError('INVALID_PATH', '系统下载目录不能位于项目目录内。');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  checkDirectory(dir);
  return dir;
}

const needPdf = () => new McpError('COMPILE_REQUIRED', '尚无可下载的正式 PDF。请先正式编译，或试编译后下载本次预览。');
const stalePdf = () => new McpError('COMPILE_STALE', '编译产物已过期，请重新编译后下载。');

function latestJob(project) {
  const job = getDb().prepare('SELECT j.id, j.status, j.published_pdf, j.engine, j.tex_version, ' +
    'p.main_file, p.compile_engine, p.tex_version AS selected_version FROM compile_jobs j JOIN projects p ON p.id=j.project_id ' +
    'WHERE j.project_id = ? ORDER BY j.id DESC LIMIT 1')
    .get(project.id);
  if (!job) throw needPdf();
  if (job.status !== 'success' || !job.published_pdf || project.main_file !== job.main_file ||
      (job.engine && job.engine !== job.compile_engine) || texYear(job.tex_version) !== texYear(job.selected_version))
    throw stalePdf();
  return job.id;
}

function pdfSource(project, previewPath) {
  // Only the task's backend-owned snapshot can be used as a preview. Never
  // pick up another review, a compiler work file or a previous legacy PDF.
  if (previewPath !== undefined) {
    if (typeof previewPath !== 'string' || !path.isAbsolute(previewPath) ||
        !/^corelatex-pdf-preview-[a-z0-9]{6}[/\\]document\.pdf$/i.test(path.relative(os.tmpdir(), previewPath)))
      throw new McpError('INVALID_PATH', '预览必须来自本次任务的试编译。');
    return { file: previewPath, source: 'preview' };
  }
  const jobId = latestJob(project);
  try { return { file: findBuild(project, String(jobId)).pdf, source: 'published', jobId }; }
  catch (error) {
    if (error instanceof HttpError) throw stalePdf();
    throw error;
  }
}

async function writePdf(file, output, signal) {
  const expected = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!expected) throw stalePdf();
  if (!expected.isFile() || expected.nlink !== 1n || path.relative(file, fs.realpathSync.native(file)))
    throw new McpError('INVALID_PATH', '不能通过链接或目录联接下载 PDF。');
  const input = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!sameExportFile(expected, await input.stat({ bigint: true }))) throw stalePdf();
    const header = Buffer.alloc(5);
    await input.read(header, 0, header.length, 0);
    if (header.toString() !== '%PDF-') throw stalePdf();
    await pipeline(input.createReadStream(), output, { signal });
    if (BigInt(output.bytesWritten) !== expected.size) throw stalePdf();
    return expected;
  } finally { await input.close(); }
}

function publish(temp, dir, title, kind) {
  checkDirectory(dir);
  for (let n = 0; n < 1000; n++) {
    const fileName = title + (n ? ' (' + n + ')' : '') + '.' + kind;
    const target = path.join(dir, fileName);
    try {
      // Publish the completed file atomically. FAT volumes may only support
      // exclusive copies. Neither operation overwrites an existing download.
      try { fs.linkSync(temp, target); }
      catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL', 'ENOSYS'].includes(error.code)) throw error;
        fs.copyFileSync(temp, target, fs.constants.COPYFILE_EXCL);
      }
      return { fileName, path: target };
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new McpError('EXPORT_FAILED', '下载目录中同名文件过多，请整理后重试。');
}

export async function exportDesktopProject(project, { kind, includeWorkspace = false, previewPath, signal, verify }) {
  if (!Number.isSafeInteger(project?.id) || project.id <= 0 || !['zip', 'pdf'].includes(kind) || typeof includeWorkspace !== 'boolean' ||
      (kind === 'pdf' && includeWorkspace) || (kind === 'zip' && previewPath !== undefined) || typeof verify !== 'function')
    throw new McpError('INVALID_ARGUMENTS', '请检查导出类型和选项。');
  signal?.throwIfAborted();
  const root = projectDir(project.id);
  checkDirectory(root);
  try { flushProjectRooms(project.id, { strict: true }); }
  catch { throw new McpError('SAVE_REQUIRED', '项目仍有未保存的修改，请保存后重试。'); }
  const pdf = kind === 'pdf' ? pdfSource(project, previewPath) : null;
  const title = safeTitle(project.name) + (pdf?.source === 'preview' ? '-预览' : '');
  const metadata = pdf ? { source: pdf.source, ...(pdf.jobId && { jobId: pdf.jobId }) } : { source: 'project', includeWorkspace };
  let temp, output, pdfStat;
  try {
    const dir = downloadsDirectory();
    const candidate = path.join(dir, '.corelatex-' + randomUUID() + '.part');
    const handle = await fs.promises.open(candidate, 'wx', 0o600);
    temp = candidate;
    try {
      output = handle.createWriteStream();
      if (pdf) {
        pdfStat = await writePdf(pdf.file, output, signal);
        if (pdf.jobId) {
          const entries = await readExportEntries(root, { strict: true, signal });
          if (entries.some(entry => entry.type === 'file' && entry.expected.mtimeNs > pdfStat.mtimeNs) ||
              !entries.some(entry => entry.type === 'file' && entry.source === path.join(root, project.main_file))) throw stalePdf();
        }
      } else {
        const entries = await readExportEntries(root, { includeWorkspace, strict: true, signal });
        await writeProjectZip(entries, output, { signal });
      }
    } finally { await handle.close(); }
    signal?.throwIfAborted();
    const staged = fs.lstatSync(temp, { bigint: true });
    await verify();
    signal?.throwIfAborted();
    if (pdf?.jobId && latestJob(project) !== pdf.jobId) throw stalePdf();
    if (pdf && !sameExportFile(pdfStat, fs.lstatSync(pdf.file, { bigint: true, throwIfNoEntry: false }))) throw stalePdf();
    if (staged.size !== BigInt(output.bytesWritten) || !sameExportFile(staged, fs.lstatSync(temp, { bigint: true })))
      throw new McpError('EXPORT_FAILED', '临时文件已变化，请重新导出。');
    return { kind, ...metadata, bytes: output.bytesWritten, ...publish(temp, dir, title, kind) };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof McpError || error instanceof HttpError || !error.syscall) throw error;
    throw new McpError('EXPORT_FAILED', error.code === 'ENOSPC' ? '下载目录空间不足。' : '导出失败，请检查项目文件和系统下载目录的访问权限。');
  } finally {
    if (temp) fs.rmSync(temp, { force: true });
  }
}
