import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execute } from './desktopPackageTools.js';
import { downloadVerified, extractZip } from './desktopDownloads.js';
import assets from './desktopAssets.json' with { type: 'json' };
import { getDb } from '../db.js';
import { HttpError } from '../util.js';
import { desktopPaths, desktopCapabilities } from './desktopToolchain.js';
import { edition, managedBin, marker, checkedDirectory, installRoot, texDirectory, texYear } from './desktopTexCatalog.js';
import { bumpRuntimeResourceRevision } from './runtimeEnvironment.js';

const jobs = new Map();
const locks = new Set();
export function managingTex() { return locks.size > 0; }
export async function withTexLock(version, work) {
  if (locks.has(version)) throw new HttpError(409, '当前版本正在处理另一个安装任务，请稍后重试。');
  locks.add(version);
  try { return await work(); } finally { locks.delete(version); }
}
export function downloadState(version) {
  const total = edition(version).bytes + assets.tex.bytes;
  const job = jobs.get(version);
  if (job && job.state !== 'ready') return { ...job };
  const present = version === 'system' ? !!desktopPaths().tex : !!managedBin(version);
  return { state: present ? 'ready' : 'idle', total, received: present ? total : 0, error: '' };
}
// Unpack only the requested year's macros. Merge static font maps and
// extend the existing filename database without running archive scripts.
async function supplement(dir, year, archive, signal) {
  const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
  const run = args => execute(tar, args, path.dirname(archive), signal, 600000);
  const entries = await run(['-tf', archive, 'common', year]);
  await run(['-xf', archive, '-C', dir, '--strip-components', '1', 'common', year]);
  const folders = new Map();
  for (const file of entries.split(/\r?\n/)) {
    const match = file.replaceAll('\\', '/').match(/^[^/]+\/texmf-dist\/(.+)\/([^/]+)$/);
    if (!match) continue;
    if (!folders.has(match[1])) folders.set(match[1], []);
    folders.get(match[1]).push(match[2]);
  }
  const dist = path.join(dir, 'texmf-dist');
  const index = [...folders].flatMap(([name, files]) => ['', './' + name + ':', ...files]);
  await fs.promises.appendFile(path.join(dist, 'ls-R'), index.join('\n') + '\n');
  const pdfmap = path.join(dir, 'texmf-var/fonts/map/pdftex/updmap/pdftex.map');
  const existing = await fs.promises.readFile(pdfmap, 'utf8');
  const names = new Set(existing.split(/\r?\n/).map(line => line.split(/\s/, 1)[0]));
  const maps = [];
  for (const enc of ['t1','ts1','t2a','t2b','t2c','x2']) {
    const file = path.join(dist, 'fonts/map/dvips/cm-super/cm-super-' + enc + '.map');
    const entries = (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/);
    maps.push(...entries.filter(line => line && !line.startsWith('%') && !names.has(line.split(/\s/, 1)[0])));
  }
  await fs.promises.appendFile(pdfmap, '\n' + maps.join('\n') + '\n');
}
async function install(version, job, { signal, beforeInstall } = {}) {
  const spec = edition(version);
  const year = texYear(version);
  const dest = texDirectory(version);
  const scratch = path.join(installRoot, '.tmp-' + randomUUID().slice(0, 8));
  const tree = path.join(scratch, 'tex');
  const archive = path.join(scratch, 'payload.zip');
  await fs.promises.mkdir(installRoot, { recursive: true });
  checkedDirectory(installRoot);
  if (fs.existsSync(dest)) throw new HttpError(409, '目标目录已经存在，请检查该版本的文件是否完整。');
  if (fs.statfsSync) {
    const stat = fs.statfsSync(installRoot);
    if (stat.bavail * stat.bsize < 2 * 1024 ** 3) throw new HttpError(409, '数据盘需要至少 2 GB 可用空间。');
  }
  await fs.promises.mkdir(scratch);
  try {
    signal?.throwIfAborted();
    const url = 'https://github.com/rstudio/tinytex-releases/releases/download/' + spec.tag + '/TinyTeX-' + spec.tag + '.zip';
    await downloadVerified({ ...spec, url }, archive, job, signal);
    const resources = path.join(scratch, 'support.zip');
    await downloadVerified(assets.tex, resources, job, signal);
    job.state = 'extracting';
    await extractZip(archive, tree, signal);
    const release = await fs.promises.readFile(path.join(tree, 'release-texlive.txt'), 'utf8');
    if (!release.includes('version ' + year)) throw new HttpError(422, '发行包的实际版本不匹配。');
    await supplement(tree, year, resources, signal);
    const caps = desktopCapabilities({ tex: path.join(tree, 'bin', 'windows') });
    if (caps.engines.length !== 3 || !caps.bibtex || !caps.synctex) throw new HttpError(422, '编译工具不完整。');
    await fs.promises.writeFile(path.join(tree, marker), JSON.stringify({ version, sha256: spec.sha256, date: new Date().toISOString() }));
    signal?.throwIfAborted();
    await beforeInstall?.();
    signal?.throwIfAborted();
    fs.renameSync(tree, dest);
    try { bumpRuntimeResourceRevision(); }
    catch (error) { fs.renameSync(dest, tree); throw error; }
    job.state = 'ready';
    return { changed: true, version, output: 'TeX Live ' + year + ' 已安装。可在项目编译器菜单中选择。' };
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function installDesktopTex(version, options) {
  const spec = edition(version);
  if (managedBin(version) || (version === 'system' && desktopPaths().tex)) return { changed: false, version, output: '该版本已安装。' };
  return withTexLock(version, async () => {
    const job = { state: 'downloading', received: 0, total: spec.bytes + assets.tex.bytes, error: '' };
    jobs.set(version, job);
    try { return await install(version, job, options); }
    catch (e) {
      job.state = 'error';
      job.error = e instanceof HttpError ? e.message : '安装未完成，请检查网络连接、数据目录权限与磁盘空间。';
      throw new HttpError(e.status || 500, job.error);
    }
  });
}
export function startDownload(version) {
  const state = downloadState(version);
  if (['downloading','extracting','ready'].includes(state.state)) return state;
  if (locks.has(version)) throw new HttpError(409, '正在管理这个版本的宏包，请稍后再试。');
  void installDesktopTex(version).catch(() => {});
  return downloadState(version);
}
export async function removeDesktopTex(version) {
  const dir = texDirectory(version);
  return withTexLock(version, async () => {
    if (!managedBin(version)) throw new HttpError(404, '找不到此应用管理的 TeX 版本。');
    const count = getDb().prepare('SELECT count(*) AS n FROM projects WHERE tex_version IN (?,?) AND deleted=0').get(version, texYear(version)).n;
    if (count) throw new HttpError(409, '仍有 ' + count + ' 个项目使用该版本。请先在项目中切换版本。');
    if (getDb().prepare('SELECT id FROM compile_leases LIMIT 1').get()) throw new HttpError(409, '请在编译结束后再卸载。');
    const old = path.join(installRoot, '.remove-' + randomUUID().slice(0, 8));
    fs.renameSync(dir, old);
    try { bumpRuntimeResourceRevision(); }
    catch (error) { fs.renameSync(old, dir); throw error; }
    jobs.delete(version);
    await fs.promises.rm(old, { recursive: true, force: true, maxRetries: 3 });
    return { removed: true, version };
  });
}
