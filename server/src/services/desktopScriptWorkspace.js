import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setImmediate as yieldToServer } from 'node:timers/promises';
import { isReservedName } from '../util.js';
import { utf8Name } from './rawPaths.js';

const MiB = 1024 * 1024;
const inputLimit = 256 * MiB, outputLimit = 128 * MiB;
const journalPrefix = '.corelatex-python-';
const conflict = () => new Error('脚本运行期间工作区发生变化，已取消写回。请检查文件后重试。');

export function validScriptName(name) {
  return !!name && name.isWellFormed() && !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name);
}

// Check each directory before descending. Resolve aliases as well as checking
// the last component, since an ancestor may itself be a Windows junction.
function inspect(file, optional = false) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: !optional });
  if (!stat) return;
  if (stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile() && stat.nlink === 1n)
      || path.relative(file, fs.realpathSync.native(file))) {
    throw new Error('脚本目录只能包含普通文件和目录，不能使用链接、硬链接或目录联接。');
  }
  return stat;
}

export function scriptDirectory(dir) {
  const stat = inspect(dir);
  if (!stat.isDirectory()) throw new Error('脚本目录无效');
  return stat;
}

function sameEntry(a, b) {
  return a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameFile(a, b) {
  return sameEntry(a, b) && b.isFile() && b.nlink === 1n && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Read only the default data stream. A copied file must never carry the
// sandbox's ACL, reparse metadata or alternate streams into the workspace.
// Stream snapshots and comparisons; retain only publishable output in memory.
function readFile(file, stat, { copyTo, retain = false } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let dest;
  try {
    if (!sameFile(stat, fs.fstatSync(fd, { bigint: true }))) throw conflict();
    if (copyTo) dest = fs.openSync(copyTo, 'wx');
    const digest = createHash('sha256');
    const size = Number(stat.size);
    const buffer = Buffer.allocUnsafe(retain ? size : Math.min(size, MiB));
    for (let offset = 0; offset < size;) {
      const start = retain ? offset : 0;
      const count = fs.readSync(fd, buffer, start, Math.min(MiB, size - offset));
      if (!count) throw conflict();
      const chunk = buffer.subarray(start, start + count);
      digest.update(chunk);
      if (dest !== undefined) fs.writeFileSync(dest, chunk);
      offset += count;
    }
    if (!sameFile(stat, fs.fstatSync(fd, { bigint: true })) || !sameFile(stat, inspect(file))) throw conflict();
    return { bytes: retain ? buffer : undefined, digest: digest.digest('hex') };
  } finally {
    try { if (dest !== undefined) fs.closeSync(dest); }
    finally { fs.closeSync(fd); }
  }
}

async function scan(root, maxBytes, maxEntries, signal, visit) {
  let entries = 0, total = 0, sinceYield = 0;
  async function descend(parent, depth) {
    const dir = fs.opendirSync(path.join(root, parent), { encoding: 'buffer' });
    try {
      for (let entry; (entry = dir.readSync());) {
        signal?.throwIfAborted();
        if (++entries > maxEntries || depth > 32) throw new Error('脚本目录的文件数量或层级超过上限');
        const name = utf8Name(entry.name);
        if (!validScriptName(name)) throw new Error('脚本目录包含无效的 Windows 文件名');
        if (isReservedName(name) || name.toLowerCase().startsWith(journalPrefix)) continue;
        const rel = path.join(parent, name);
        const file = path.join(root, rel);
        const stat = inspect(file);
        if (stat.isDirectory()) {
          visit(rel, stat);
          await descend(rel, depth + 1);
        } else {
          total += Number(stat.size);
          if (total > maxBytes) throw new Error('脚本目录大小超过上限，请减少工作区文件或脚本输出。');
          visit(rel, stat, file);
          sinceYield += Number(stat.size);
        }
        if (entries % 32 === 0 || sinceYield >= 4 * MiB) {
          sinceYield = 0;
          await yieldToServer();
        }
      }
    } finally { dir.closeSync(); }
  }
  await descend('', 0);
  signal?.throwIfAborted();
}

// A script can add or update ordinary files. Never mirror deletions, empty
// directories, or a replacement of a directory with a file (or vice versa).
export async function snapshotScriptWorkspace(root, work, signal) {
  const original = new Map([['', { stat: scriptDirectory(root) }]]);
  fs.mkdirSync(work);
  const copy = scriptDirectory(work);
  await scan(root, inputLimit, 5000, signal, (rel, stat, file) => {
    const dest = path.join(work, rel);
    if (!file) fs.mkdirSync(dest);
    const digest = file && readFile(file, stat, { copyTo: dest }).digest;
    original.set(rel, { stat, digest });
  });

  return async function publishChanges() {
    if (!sameEntry(copy, scriptDirectory(work))) throw conflict();
    const changes = [];
    let bytes = 0;
    await scan(work, inputLimit + outputLimit, 6000, signal, (rel, stat, file) => {
      const before = original.get(rel);
      if (before && stat.isDirectory() !== before.stat.isDirectory()) throw conflict();
      if (!file) return;
      const retain = bytes + Number(stat.size) <= outputLimit && changes.length < 1000;
      const data = readFile(file, stat, { retain });
      if (data.digest === before?.digest) return;
      if (!retain) throw new Error('脚本输出超过 128 MiB 或 1000 个文件，已取消写回。');
      bytes += data.bytes.length;
      changes.push({ rel, target: path.join(root, rel), before, bytes: data.bytes });
    });
    if (changes.length) commit(root, original, changes, signal);
  };
}

// Validate the whole batch before touching any destination. Commit without
// yielding to other editor requests. Exclusive creation also protects files
// that another process creates after validation.
function commit(root, original, changes, signal) {
  const created = [];
  function checkParents(rel, create = false) {
    if (!sameEntry(original.get('').stat, scriptDirectory(root))) throw conflict();
    let parent = '';
    for (const name of rel.split(path.sep).slice(0, -1)) {
      parent = path.join(parent, name);
      const dir = path.join(root, parent);
      const before = original.get(parent);
      const now = inspect(dir, true);
      if (before) {
        if (!now?.isDirectory() || !sameEntry(before.stat, now)) throw conflict();
      } else {
        if (now) throw conflict();
        if (!create) return;
        fs.mkdirSync(dir);
        const stat = scriptDirectory(dir);
        created.push({ dir, stat });
        original.set(parent, { stat });
      }
    }
  }
  for (const { rel, target, before } of changes) {
    checkParents(rel);
    const now = inspect(target, true);
    if (before ? !sameFile(before.stat, now) : now) throw conflict();
    if (now && !(now.mode & 0o222n)) throw new Error('脚本不能覆盖工作区中的只读文件。');
  }
  signal?.throwIfAborted();
  const journal = fs.mkdtempSync(path.join(root, journalPrefix));
  let keep = false;
  try {
    for (const [index, change] of changes.entries()) {
      const { rel, target, before, bytes } = change;
      checkParents(rel, true);
      if (before) {
        if (!sameFile(before.stat, inspect(target))) throw conflict();
        const backup = path.join(journal, String(index));
        fs.renameSync(target, backup);
        change.backup = backup;
        const moved = inspect(backup);
        if (!sameEntry(before.stat, moved) || moved.size !== before.stat.size
            || readFile(backup, moved).digest !== before.digest) throw conflict();
        change.moved = moved;
      }
      const fd = fs.openSync(target, 'wx');
      try {
        change.installed = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, bytes);
      } finally {
        fs.closeSync(fd);
        // On NTFS the last-write timestamp can change as the handle closes.
        const installed = inspect(target);
        if (!sameEntry(change.installed, installed)) throw conflict();
        change.installed = installed;
      }
    }
    // An editor may have held its original file open across the rename.
    for (const { backup, moved } of changes) {
      if (backup && !sameFile(moved, inspect(backup))) throw conflict();
    }
  } catch (error) {
    const failures = [];
    for (const { rel, target, installed, backup } of changes.reverse()) {
      if (!installed && !backup) continue;
      try {
        checkParents(rel);
        if (installed) {
          if (!sameFile(installed, inspect(target))) throw conflict();
          fs.unlinkSync(target);
        }
        if (backup) {
          if (inspect(target, true)) throw conflict();
          fs.renameSync(backup, target);
        }
      } catch (failure) { failures.push(failure); }
    }
    for (const { dir, stat } of created.reverse()) {
      try { if (sameEntry(stat, inspect(dir))) fs.rmdirSync(dir); } catch { /* only remove empty directories */ }
    }
    if (failures.length) {
      keep = true;
      throw new AggregateError([error, ...failures], '脚本结果写回失败，请保留并恢复备份目录 ' + journal);
    }
    throw error;
  } finally {
    if (!keep) fs.rmSync(journal, { recursive: true, force: true, maxRetries: 3 });
  }
}
