import fs from 'node:fs';
import path from 'node:path';
import { assertStorageQuota } from '../quotas.js';
import { HttpError, isUtf8Text, safeJoin } from '../util.js';

export const MAX_BYTES = 1024 * 1024;

// Match the visible project tree. No hidden paths, workspace, aliases or
// symlinks, including intermediate symlinks above a proposed new file.
export function sourceTarget(root, relative) {
  if (typeof relative !== 'string' || /[\\:\x00-\x1f\x7f]/.test(relative) || Buffer.byteLength(relative) > 4096)
    throw new HttpError(400, '请使用项目内的相对文件路径');
  const parts = relative.split('/');
  if (parts.some(part => !part || part.toLowerCase() === '_workspace' || part.startsWith('.') ||
      /[. ]$/.test(part) || Buffer.byteLength(part) > 255))
    throw new HttpError(400, '只能访问正式项目文件，不能访问隐藏路径或工作区');
  const abs = safeJoin(root, relative);
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new HttpError(403, '无效的项目目录');
  let current = path.resolve(root);
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return { abs };
    if (stat.isSymbolicLink()) throw new HttpError(403, '不能访问符号链接');
    if (process.platform === 'win32' && path.basename(fs.realpathSync.native(current)) !== part)
      throw new HttpError(400, '文件路径须与项目文件树中的名称完全一致');
    if (current !== abs ? !stat.isDirectory() : !stat.isFile())
      throw new HttpError(409, '文件与目录冲突：' + relative);
    if (current === abs) {
      if (stat.nlink !== 1) throw new HttpError(403, '不能访问硬链接文件');
      return { abs, stat };
    }
  }
}

export function readSource(root, relative) {
  const { abs, stat } = sourceTarget(root, relative);
  if (!stat) return null;
  if (stat.size > MAX_BYTES) throw new HttpError(413, '单个文本文件不能超过 1 MiB');
  const bytes = fs.readFileSync(abs);
  if (!isUtf8Text(bytes)) throw new HttpError(422, '仅支持有效的 UTF-8 文本文件：' + relative);
  return bytes.toString('utf8');
}

// An author can accept only part of a batch or have less space available
// than at submission. Charge just the files actually about to be written.
export function checkExternalGrowth(db, cs, plans) {
  if (!cs.externalAgent) return;
  const growth = plans.reduce((total, plan) =>
    total + Buffer.byteLength(plan.content) - Buffer.byteLength(plan.current ?? ''), 0);
  if (growth <= 0) return;
  const owner = db.prepare('SELECT u.* FROM users u JOIN projects p ON p.owner_id=u.id WHERE p.id=?').get(cs.project_id);
  assertStorageQuota(owner, growth);
}
