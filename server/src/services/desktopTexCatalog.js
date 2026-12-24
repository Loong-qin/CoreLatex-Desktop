import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DESKTOP } from '../config.js';
import { HttpError } from '../util.js';

// Only official locked release assets are accepted. The UI and agent supply a
// version key, never a URL, drive, archive path, or shell command.
export const systemYear = '2025';
export const editions = Object.freeze({
  '2024': { tag: 'v2025.02', bytes: 248638199, sha256: 'eebfcce48f31b40dbc4d256d561c271f9c4dfbbfebfb4908f42cde8cce8c3b30' },
  system: { tag: 'v2026.02', bytes: 255181493, sha256: 'a6256d9407a0b1c18d1f8846c9b016b588dd091720b49e22348c25c9ec5b0f53' },
  '2026': { tag: 'v2026.12.04', bytes: 247208730, sha256: '9f9bcabca00fa0a776cb709c090176baf8cf1e210ec4cd23d13ead35ba24cf97' },
});
export const installRoot = path.join(DATA_DIR, 'runtime', 'texlive');
export const packageRoot = path.join(DATA_DIR, 'runtime', 'texmf');
export const marker = '.corelatex-tex.json';

export const texYear = version => version === 'system' ? systemYear : version;
export function edition(version) {
  if (!DESKTOP || typeof version !== 'string' || !Object.hasOwn(editions, version))
    throw new HttpError(400, '请选择列表中的可下载版本。');
  return editions[version];
}
export function texDirectory(version) {
  edition(version);
  return path.join(installRoot, texYear(version));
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
    if (!path.relative(path.join(installRoot, texYear(version), 'bin', 'windows'), bin)) return version;
  }
  return 'system';
}
export function extraTree(version) {
  if (version !== 'system') edition(version);
  return path.join(packageRoot, version);
}
