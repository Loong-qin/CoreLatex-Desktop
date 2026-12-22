import { getDb } from '../db.js';
import { HttpError } from '../util.js';
import { extraTree, managedBin } from './desktopTexCatalog.js';
import { withTexLock } from './desktopTexInstall.js';
import { listDesktopPackages, installDesktopPackages, removeDesktopPackage } from './desktopTexPackages.js';

const jobs = new Map();
function ensureVersion(version) {
  if (version !== 'system' && !managedBin(version)) throw new HttpError(409, '请先下载这个 TeX Live 版本。');
}
function beforeChange() {
  if (getDb().prepare("SELECT id FROM compile_leases WHERE state='running' LIMIT 1").get())
    throw new HttpError(409, '当前有编译正在运行，请在编译结束后再安装或移除宏包。');
}
export async function packageStatus(version, query) {
  ensureVersion(version);
  const { installed, results: matches, year, total } = await listDesktopPackages(version, query);
  const job = jobs.get(version);
  return { installed, matches, year, total, root: extraTree(version), state: 'idle', error: '',
    ...(query && job?.state === 'error' ? {} : job) };
}
export function installPackages(version, names, options = {}, background = false) {
  ensureVersion(version);
  if (!Array.isArray(names) || !names.length || names.length > 50 ||
    names.some(name => typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9+_.-]{0,99}$/.test(name)))
    throw new HttpError(400, '请填写有效的 TeX Live 宏包名称。');
  const job = { state: 'installing', error: '' };
  const task = withTexLock(version, async () => {
    jobs.set(version, job);
    try {
      const result = await installDesktopPackages(version, names, { ...options, beforeInstall() {
        options.beforeInstall?.();
        beforeChange();
      } });
      job.state = 'ready';
      return result;
    } catch (error) {
      job.state = 'error';
      job.error = error instanceof HttpError ? error.message : '宏包安装失败，请检查网络或数据目录权限后重试。';
      throw error;
    }
  });
  if (!background || jobs.get(version) !== job) return task;
  task.catch(() => {});
  return { ...job };
}
export function removePackage(version, name) {
  ensureVersion(version);
  return withTexLock(version, async () => {
    const result = await removeDesktopPackage(version, name, { beforeInstall: beforeChange });
    jobs.delete(version);
    return result;
  });
}
