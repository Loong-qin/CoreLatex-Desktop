import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DESKTOP } from '../config.js';
import { HttpError } from '../util.js';

// Only official locked release assets are accepted. The UI and agent supply a
// version key, never a URL, drive, archive path, or shell command.
export const editions = Object.freeze({
  '2026': { tag: 'v2026.12.04', bytes: 247208730, sha256: '9f9bcabca00fa0a776cb709c090176baf8cf1e210ec4cd23d13ead35ba24cf97',
    warning: '部分文稿使用此版 pdfLaTeX 可能异常退出，遇到此情况请切回内置版。' },
});
export const installRoot = path.join(DATA_DIR, 'runtime', 'texlive');
export const packageRoot = path.join(DATA_DIR, 'runtime', 'texmf');
export const marker = '.corelatex-tex.json';

export function edition(version) {
  if (!DESKTOP || typeof version !== 'string' || !Object.hasOwn(editions, version))
    throw new HttpError(400, '请选择列表中的可下载版本。');
  return editions[version];
}
export function texDirectory(version) {
  edition(version);
  return path.join(installRoot, version);
}
export function checkedDirectory(folder) {
  const real = fs.realpathSync.native(folder);
  if (path.relative(folder, real) || !fs.lstatSync(folder).isDirectory()) throw new HttpError(409, '运行环境目录不能使用链接或目录联接。');
  return real;
}
export function managedBin(version) {
  const dir = texDirectory(version);
  if (!fs.existsSync(dir)) return '';
  try {
    checkedDirectory(dir);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, marker), 'utf8'));
    const bin = path.join(dir, 'bin', 'windows');
    if (meta.version !== version || meta.sha256 !== editions[version].sha256) return '';
    checkedDirectory(bin);
    return bin;
  } catch { return ''; }
}
export function texKey(bin) {
  if (DESKTOP && bin) for (const version of Object.keys(editions)) {
    if (!path.relative(path.join(installRoot, version, 'bin', 'windows'), bin)) return version;
  }
  return 'system';
}
export function extraTree(version) {
  if (version !== 'system') edition(version);
  return path.join(packageRoot, version);
}
