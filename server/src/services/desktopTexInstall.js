import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { getDb } from '../db.js';
import { HttpError } from '../util.js';
import { desktopPaths, desktopCapabilities } from './desktopToolchain.js';
import { edition, managedBin, marker, checkedDirectory, installRoot, texDirectory } from './desktopTexCatalog.js';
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
  const { bytes: total } = edition(version);
  const job = jobs.get(version);
  if (job && job.state !== 'ready') return { ...job };
  const present = !!managedBin(version);
  return { state: present ? 'ready' : 'idle', total, received: present ? total : 0, error: '' };
}
function windowsTool(name, args, cwd, signal) {
  const windows = process.env.SystemRoot;
  const system = path.join(windows, 'System32');
  return spawn(path.join(system, name), args, { cwd, windowsHide: true, signal,
    stdio: ['ignore', 'pipe', 'ignore'], env: { SystemRoot: windows, WINDIR: windows, PATH: system,
      TMP: cwd, TEMP: cwd, NoDefaultCurrentDirectoryInExePath: '1' } });
}
function completed(child, message) {
  return new Promise((resolve, reject) => {
    child.once('error', () => reject(new HttpError(503, message)));
    child.once('close', code => code === 0 ? resolve() : reject(new HttpError(503, message)));
  });
}
async function fetchZip(spec, dest, job, signal) {
  const address = 'https://github.com/rstudio/tinytex-releases/releases/download/' + spec.tag + '/TinyTeX-' + spec.tag + '.zip';
  const hash = createHash('sha256');
  const child = windowsTool('curl.exe', ['-q', '--fail', '--silent', '--location', '--proto', '=https',
    '--proto-redir', '=https', '--connect-timeout', '25', '--max-time', '1800', '--', address], path.dirname(dest), signal);
  const exit = completed(child, '下载未完成，请检查 GitHub 网络连接及 Windows curl 组件后重试。');
  const copy = pipeline(child.stdout, async function* (stream) {
    for await (const chunk of stream) {
      job.received += chunk.length;
      if (job.received > spec.bytes) throw new HttpError(422, '发行包大小异常，已停止安装。');
      hash.update(chunk);
      yield chunk;
    }
  }, fs.createWriteStream(dest, { flags: 'wx' }));
  try { await Promise.all([exit, copy]); }
  catch (e) { child.kill(); await Promise.allSettled([exit, copy]); throw e; }
  if (job.received !== spec.bytes || hash.digest('hex') !== spec.sha256)
    throw new HttpError(422, '发行包校验失败，没有安装。请重新下载。');
}

// Add only the static Chinese typesetting resources already shipped with
// CoreLatex. No post-install script, system TeX tree or registry edits.
async function supplement(dir) {
  const source = path.resolve(desktopPaths().tex, '../..');
  const dist = path.join(dir, 'texmf-dist');
  const extras = checkedDirectory(path.join(process.env.CORELATEX_RUNTIME_DIR, 'tex-addons', '2026'));
  const index = [];
  const embedded = path.join(source, 'texmf-dist');
  for (const [base, name] of [[extras, ''], [embedded, 'fonts/truetype/public/yinshui'], [embedded, 'fonts/sfd/ttf2pk']]) {
    checkedDirectory(path.join(base, name));
    const walk = async rel => {
      const src = path.join(base, rel);
      const entries = await fs.promises.readdir(src, { withFileTypes: true });
      await fs.promises.mkdir(path.join(dist, rel), { recursive: true });
      if (rel) index.push('', './' + rel + ':', ...entries.map(e => e.name));
      for (const e of entries) {
        if (e.isDirectory()) await walk(rel ? rel + '/' + e.name : e.name);
        else if (e.isFile()) await fs.promises.copyFile(path.join(src, e.name), path.join(dist, rel, e.name));
        else throw new HttpError(409, '内置宏包目录包含不支持的文件。');
      }
    };
    await walk(name);
  }
  for (const name of ['yinshui', 'synctex']) {
    const file = 'tlpkg/tlpobj/' + name + '.tlpobj';
    await fs.promises.copyFile(path.join(source, 'texmf-dist', file), path.join(dist, file));
  }
  await fs.promises.appendFile(path.join(dist, 'ls-R'), index.join('\n') + '\n');
  const sync = 'bin/windows/synctex.exe';
  if (!fs.existsSync(path.join(dir, sync))) await fs.promises.copyFile(path.join(source, sync), path.join(dir, sync));
}
async function install(version, job, { signal, beforeInstall } = {}) {
  const spec = edition(version);
  const dest = texDirectory(version);
  const scratch = path.join(installRoot, '.tmp-' + randomUUID().slice(0, 8));
  const tree = path.join(scratch, 'tex');
  const archive = path.join(scratch, 'payload.zip');
  await fs.promises.mkdir(installRoot, { recursive: true });
  checkedDirectory(installRoot);
  if (fs.existsSync(dest)) throw new HttpError(409, '目标目录已经存在，请检查该版本的文件是否完整。');
  if (fs.statfsSync) {
    const stat = fs.statfsSync(installRoot);
    if (stat.bavail * stat.bsize < 1.5 * 1024 ** 3) throw new HttpError(409, '数据盘需要至少 1.5 GB 可用空间。');
  }
  await fs.promises.mkdir(scratch);
  try {
    signal?.throwIfAborted();
    await fetchZip(spec, archive, job, signal);
    job.state = 'extracting';
    await fs.promises.mkdir(tree);
    const extractor = windowsTool('tar.exe', ['-xf', archive, '-C', tree, '--strip-components', '1'], scratch, signal);
    extractor.stdout.resume();
    await completed(extractor, '解压失败。请检查数据盘空间、路径长度和 Windows tar 组件。');
    const release = await fs.promises.readFile(path.join(tree, 'release-texlive.txt'), 'utf8');
    if (!release.includes('version ' + version)) throw new HttpError(422, '发行包的实际版本不匹配。');
    await supplement(tree);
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
    return { changed: true, version, output: 'TeX Live ' + version + ' 已安装。可在项目编译器菜单中选择。' };
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

export async function installDesktopTex(version, options) {
  const spec = edition(version);
  if (managedBin(version)) return { changed: false, version, output: '该版本已安装。' };
  return withTexLock(version, async () => {
    const job = { state: 'downloading', received: 0, total: spec.bytes, error: '' };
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
    const count = getDb().prepare('SELECT count(*) AS n FROM projects WHERE tex_version=? AND deleted=0').get(version).n;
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
