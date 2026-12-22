import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from '../util.js';
import { bumpRuntimeResourceRevision } from './runtimeEnvironment.js';

// All writable paths descend from the app's data directory, never the
// installation directory. Reject junctions before traversing a component.
export function directory(parent, name, create = true) {
  const dir = path.join(parent, name);
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || path.relative(dir, fs.realpathSync.native(dir)))) {
    throw new HttpError(409, '扩展目录不能是链接或重定向目录');
  }
  if (!info && create) fs.mkdirSync(dir);
  return dir;
}

export async function execute(exe, args, cwd, signal, timeout = 120000) {
  const windows = process.env.SystemRoot || 'C:\\Windows';
  try {
    const result = await promisify(childProcess.execFile)(exe, args, { cwd, signal, windowsHide: true,
      env: { SystemRoot: windows, WINDIR: windows, TMP: cwd, TEMP: cwd, NoDefaultCurrentDirectoryInExePath: '1' },
      timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' });
    return result.stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const message = error.code === 'ENOENT' ? '缺少 ' + path.basename(exe) : error.stderr?.trim().slice(-300);
    throw new HttpError(422, message || '扩展安装工具未能完成操作');
  }
}

// Mutations run under the desktop runtime lock. The manifest travels with the
// data so an interrupted publication cannot expose a partially extracted tree.
export async function changeTree(ctx, { signal, beforeInstall }, apply) {
  const temp = fs.mkdtempSync(path.join(ctx.root, '.change-'));
  const stage = path.join(temp, 'tree');
  try {
    if (fs.existsSync(ctx.tree)) {
      await fs.promises.cp(ctx.tree, stage, { recursive: true, async filter(src) {
        signal?.throwIfAborted();
        const info = await fs.promises.lstat(src);
        if (!info.isDirectory() && !info.isFile()) throw new HttpError(409, '扩展目录包含链接');
        return true;
      } });
    } else fs.mkdirSync(stage);
    const result = await apply(temp, stage);
    if (result?.changed === false) return result;
    signal?.throwIfAborted();
    await beforeInstall?.();
    signal?.throwIfAborted();
    if (fs.existsSync(ctx.previous)) fs.rmSync(ctx.previous, { recursive: true, force: true, maxRetries: 3 });
    const old = fs.existsSync(ctx.tree);
    if (old) fs.renameSync(ctx.tree, ctx.previous);
    let moved = false;
    try {
      fs.renameSync(stage, ctx.tree);
      moved = true;
      bumpRuntimeResourceRevision();
    } catch (error) {
      if (moved) fs.renameSync(ctx.tree, stage);
      if (old) fs.renameSync(ctx.previous, ctx.tree);
      throw error;
    }
    if (old) {
      try { await fs.promises.rm(ctx.previous, { recursive: true, force: true, maxRetries: 3 }); } catch { /* retry at next mutation */ }
    }
    return result;
  } catch (error) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw new HttpError(409, '扩展目录正在使用或没有写入权限，请在任务结束后重试');
    throw error;
  } finally { await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 }); }
}
