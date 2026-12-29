import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { flushProjectRooms } from '../collab.js';
import { isReviewAssetPath, previewMimeType } from './agent/fileReview.js';
import { validScriptName } from './desktopScriptWorkspace.js';
import { utf8Name } from './rawPaths.js';

const visible = name => validScriptName(name) && !name.startsWith('.') &&
  name.toLowerCase() !== '_workspace' && Buffer.byteLength(name) <= 255;
const invalid = ErrorType => new ErrorType('INVALID_PATH', '请使用项目文件树中的规范相对路径，不能访问链接或隐藏项。');
const changed = ErrorType => new ErrorType('FILE_CHANGED', '检查期间文件或目录已变化，请重新核对。');

// Check each existing component before descending, including the workspace
// root. A missing component may be a directory created only in the draft.
function locate(task, relative, directory, ErrorType) {
  if (typeof relative !== 'string' || relative.trim() !== relative || Buffer.byteLength(relative) > 4096 ||
      (!directory && (!relative || relative === '_workspace'))) throw invalid(ErrorType);
  const parts = relative ? relative.split('/') : [];
  if (!parts.every((s, i) => visible(s) || (i === 0 && s === '_workspace'))) throw invalid(ErrorType);
  let abs = path.resolve(task.projectDir);
  let stat = fs.lstatSync(abs, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || path.relative(abs, fs.realpathSync.native(abs))) throw invalid(ErrorType);
  for (const [i, part] of parts.entries()) {
    abs = path.join(abs, part);
    stat = fs.lstatSync(abs, { bigint: true, throwIfNoEntry: false });
    if (!stat) return {};
    const expectDirectory = directory || i < parts.length - 1;
    if (expectDirectory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) throw invalid(ErrorType);
    const real = fs.realpathSync.native(abs);
    if (path.relative(abs, real) || path.basename(real) !== part) throw invalid(ErrorType);
  }
  return { abs, stat };
}

function same(a, b) {
  return b && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
}

// Never load a possibly large file into a single buffer. Hash the opened
// handle, then verify both that handle and the original name before reporting.
async function digestFile(task, relative, { abs, stat }, type, ErrorType) {
  const file = await fs.promises.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0));
  try {
    if (!same(stat, await file.stat({ bigint: true }))) throw changed(ErrorType);
    const hash = createHash('sha256');
    const size = Number(stat.size);
    const block = Buffer.allocUnsafe(Math.min(size, 64 * 1024));
    // Like read_file, allow custom UTF-8 TeX inputs and reject NULs. A
    // multibyte code point can straddle two consecutive read buffers.
    const decoder = type === 'text' && new TextDecoder('utf-8', { fatal: true });
    for (let offset = 0; offset < size;) {
      task.signal?.throwIfAborted();
      const { bytesRead } = await file.read(block, 0, Math.min(block.length, size - offset), offset);
      if (!bytesRead) throw changed(ErrorType);
      const chunk = block.subarray(0, bytesRead);
      hash.update(chunk);
      offset += bytesRead;
      if (type === 'text') {
        try {
          if (chunk.includes(0)) type = 'binary';
          else decoder.decode(chunk, { stream: offset < size });
        } catch { type = 'binary'; }
      }
    }
    if (!same(stat, await file.stat({ bigint: true })) ||
        !same(stat, locate(task, relative, false, ErrorType).stat)) throw changed(ErrorType);
    return { type, size, sha256: hash.digest('hex') };
  } finally { await file.close(); }
}

export async function inspectFile(task, { path: relative, view = 'effective' }, ErrorType) {
  if (!['effective', 'project'].includes(view)) throw new ErrorType('INVALID_ARGUMENTS', '请选择 effective 或 project。');
  task.signal?.throwIfAborted();
  if (task.project?.id != null) flushProjectRooms(task.project.id, { strict: true });
  const disk = locate(task, relative, false, ErrorType);
  const scope = relative.startsWith('_workspace/') ? 'workspace' : 'project';
  const draft = scope === 'project' && task.changesetBuffer.find(f => f.path.toLowerCase() === relative.toLowerCase());
  if (draft && draft.path !== relative) throw invalid(ErrorType);
  const staged = view === 'effective' && !!draft;
  const result = { path: relative, scope, view, staged, deletionPending: draft?.after === null };
  if (staged ? draft.after === null : !disk.stat)
    return { ...result, exists: false, type: null, size: null, sha256: null };
  const encoding = staged && draft.encoding === 'base64' ? 'base64' : 'utf8';
  const mime = previewMimeType(relative);
  const type = mime === 'application/pdf' ? 'pdf' : mime.startsWith('image/') ? 'image'
    : encoding === 'base64' || isReviewAssetPath(relative) ? 'binary' : 'text';
  const meta = staged ? { type,
    size: Buffer.byteLength(draft.after, encoding),
    sha256: createHash('sha256').update(draft.after, encoding).digest('hex'),
  } : await digestFile(task, relative, disk, type, ErrorType);
  task.signal?.throwIfAborted();
  // Remember a physical observation for deletion checks, never an edit range.
  if (!staged) task.fileObservations?.set(relative, meta.sha256);
  return { ...result, exists: true, ...meta };
}

export function listDirectory(task, { directory = '', offset = 0, limit = 100 }, ErrorType) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
    throw new ErrorType('INVALID_ARGUMENTS', '请使用从 0 开始的偏移量和 1 至 500 的条目数。');
  const { abs, stat } = locate(task, directory, true, ErrorType);
  const prefix = directory ? directory + '/' : '';
  const entries = new Map();
  if (stat) {
    for (const bytes of fs.readdirSync(abs, { encoding: 'buffer' })) {
      const name = utf8Name(bytes);
      if (!visible(name) || Buffer.byteLength(prefix + name) > 4096) continue;
      const child = fs.lstatSync(path.join(abs, name), { throwIfNoEntry: false });
      if (child?.isDirectory()) entries.set(name, 'directory');
      else if (child?.isFile() && child.nlink === 1) entries.set(name, 'file');
      else entries.set(name, null); // A draft must never reintroduce a link.
    }
    if (!same(stat, locate(task, directory, true, ErrorType).stat)) throw changed(ErrorType);
  }
  const staged = new Set();
  const drafts = prefix.startsWith('_workspace/') ? [] : task.changesetBuffer;
  for (const file of drafts) {
    if (!file.path.startsWith(prefix)) continue;
    const [name, ...rest] = file.path.slice(prefix.length).split('/');
    if (!visible(name) || entries.get(name) === null) continue;
    if (file.after === null) {
      if (!rest.length) entries.delete(name);
      continue;
    }
    const type = rest.length ? 'directory' : 'file';
    if (entries.has(name) && entries.get(name) !== type) throw changed(ErrorType);
    entries.set(name, type);
    staged.add(name);
  }
  if (!stat && !entries.size && directory !== '_workspace')
    throw new ErrorType('NOT_FOUND', '项目目录不存在。');
  // Sort and paginate the merged view so staged edits never duplicate an
  // entry, and removals do not consume a page slot.
  const names = [...entries.keys()].filter(name => entries.get(name)).sort();
  const files = names.slice(offset, offset + limit).map(name =>
    ({ path: prefix + name, type: entries.get(name), staged: staged.has(name) }));
  return { directory, offset, limit, total: names.length, files,
    nextOffset: offset + files.length < names.length ? offset + files.length : null };
}
