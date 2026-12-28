import fs from 'node:fs';
import path from 'node:path';
import { directory, execute, changeTree } from './desktopPackageTools.js';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, DESKTOP } from '../config.js';
import { HttpError } from '../util.js';
import { RUNTIME_DIR } from './runtimeEnvironment.js';
import { desktopPaths, desktopExecutable } from './desktopToolchain.js';
import { systemYear } from './desktopTexCatalog.js';

const helper = fileURLToPath(new URL('./desktopTexArchive.py', import.meta.url));
const validName = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9+_.-]{0,99}$/.test(name);
const MANIFEST = '.corelatex-packages.json';
const MIB = 1024 * 1024;
const indexes = new Map();
const archiveMirrors = year => [
  'https://mirror.nju.edu.cn/tex-historic/systems/texlive/' + year + '/tlnet-final',
  'https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/' + year + '/tlnet-final',
];
const mirrors = {
  '2024': archiveMirrors('2024'),
  system: archiveMirrors(systemYear),
  '2026': [
    'https://mirrors.tuna.tsinghua.edu.cn/CTAN/systems/texlive/tlnet',
    'https://mirrors.ustc.edu.cn/CTAN/systems/texlive/tlnet',
  ],
};

function context(version) {
  if (!DESKTOP || process.platform !== 'win32') throw new HttpError(409, '仅适用于 Windows 桌面版');
  if (typeof version !== 'string' || !Object.hasOwn(mirrors, version)) throw new HttpError(400, '不支持该 TeX 版本');
  const runtime = process.env.CORELATEX_RUNTIME_DIR;
  if (!runtime || !path.isAbsolute(runtime)) throw new HttpError(503, '缺少桌面运行环境');
  const year = version === 'system' ? systemYear : version;
  const bin = desktopPaths().tex;
  if (version === 'system' && !bin) throw new HttpError(409, '请先安装 TeX Live ' + year);
  const base = version === 'system' ? path.resolve(bin, '../..') : path.join(RUNTIME_DIR, 'texlive', version);
  const db = path.join(base, 'tlpkg', 'texlive.tlpdb');
  if (!fs.existsSync(db)) throw new HttpError(409, '请先安装 TeX Live ' + year);
  const root = directory(directory(DATA_DIR, 'runtime'), 'texmf');
  const tree = directory(root, version, false);
  const previous = directory(root, '.' + version + '.previous', false);
  // A crash between the two renames must not erase the last good tree.
  if (!fs.existsSync(tree) && fs.existsSync(previous)) fs.renameSync(previous, tree);
  return { version, year, root, tree, previous, base, db };
}

function localPackages(ctx) {
  const packages = new Map();
  const readRecord = record => {
    if (!/^category (?:Package|TLCore)$/m.test(record)) return;
    const name = record.match(/^name (.+)$/m)?.[1];
    if (!validName(name) || name.startsWith('00texlive.')) return;
    packages.set(name, { name, managed: false, revision: Number(record.match(/^revision (\d+)/m)?.[1] || 0),
      description: record.match(/^shortdesc (.+)$/m)?.[1] || '',
      dependencies: Array.from(record.matchAll(/^depend (.+)$/gm), m => m[1]) });
  };
  const records = fs.readFileSync(ctx.db, 'utf8').split(/\r?\n\r?\n/);
  if (records[0].match(/^depend release\/(\d{4})$/m)?.[1] !== ctx.year) throw new HttpError(409, '本地 TeX Live 版本不符');
  records.forEach(readRecord);
  // Some extra packages (e.g. ctex) are added by the offline installer after
  // TinyTeX is built and exist only as individual package metadata files.
  const extras = path.join(ctx.base, 'texmf-dist', 'tlpkg', 'tlpobj');
  if (fs.existsSync(extras)) for (const file of fs.readdirSync(extras)) {
    if (file.endsWith('.tlpobj')) readRecord(fs.readFileSync(path.join(extras, file), 'utf8'));
  }
  const file = path.join(ctx.tree, MANIFEST);
  if (fs.existsSync(file)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (manifest.version !== ctx.version) throw new Error();
      for (const entry of manifest.packages) {
        if (!validName(entry.name) || !entry.dependencies.every(validName) ||
            !entry.files.every(f => typeof f === 'string' && !/[\\:*?"<>|~\0]/.test(f)
              && f.split('/').every(part => part && !part.startsWith('.') && !/[. ]$/.test(part)))) throw new Error();
        packages.set(entry.name, { ...entry, managed: true });
      }
    } catch { throw new HttpError(409, '附加宏包清单损坏，请检查数据目录'); }
  }
  return packages;
}

async function download(url, cwd, filename, limit, signal) {
  // Disable .curlrc. Do not follow redirects, accept alternate protocols or
  // inherit proxy settings, host credentials, PATH or other user tool paths.
  const curl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
  await execute(curl, ['-q', '--fail', '--silent', '--show-error', '--proto', '=https',
    '--connect-timeout', '12', '--max-time', '60', '--max-filesize', String(limit), '--output', filename, url], cwd, signal);
  const info = fs.statSync(path.join(cwd, filename));
  if (info.size < 1 || info.size > limit) throw new HttpError(422, '宏包下载大小不符');
}

function python(ctx, cwd, signal, ...args) {
  return execute(desktopExecutable('python'), ['-I', '-B', '-S', '-X', 'utf8', helper, ...args], cwd, signal);
}

async function readIndex(ctx, signal) {
  desktopExecutable('python');
  // Cache only the compressed upstream bytes and their checksum, outside the
  // TDS tree. Re-validate both checksum and release before using any disk cache.
  const cache = directory(directory(RUNTIME_DIR, 'texmf-index'), ctx.year);
  const origins = mirrors[ctx.version];
  const parse = async (dir, repository) => {
    const rows = JSON.parse(await python(ctx, dir, signal, 'index', ctx.year));
    return { repository, entries: new Map(rows.map(row => [row.name, row])) };
  };
  const cached = path.join(cache, 'repository');
  if (fs.existsSync(cached) && Date.now() - fs.statSync(cached).mtimeMs < 6 * 3600000) {
    const origin = fs.readFileSync(cached, 'utf8');
    if (origins.includes(origin)) {
      try { return await parse(cache, origin); } catch { signal?.throwIfAborted(); }
    }
  }
  let lastError;
  for (const origin of origins) {
    const temp = fs.mkdtempSync(path.join(cache, '.index-'));
    try {
      await download(origin + '/tlpkg/texlive.tlpdb.sha512', temp, 'index.sha512', 4096, signal);
      await download(origin + '/tlpkg/texlive.tlpdb.xz', temp, 'index.xz', 12 * MIB, signal);
      const result = await parse(temp, origin);
      fs.writeFileSync(path.join(temp, 'repository'), origin);
      for (const key of ['index.xz', 'index.sha512', 'repository']) fs.renameSync(path.join(temp, key), path.join(cache, key));
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error;
    } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
  }
  throw new HttpError(502, '无法获取 TeX Live ' + ctx.year + ' 宏包索引，' + lastError.message);
}

function indexFor(ctx, signal) {
  const cached = indexes.get(ctx.year);
  if (cached && Date.now() - cached.time < 6 * 3600000) return cached.promise;
  const promise = readIndex(ctx, signal).catch(error => { indexes.delete(ctx.year); throw error; });
  indexes.set(ctx.year, { time: Date.now(), promise });
  return promise;
}

export async function listDesktopPackages(version, query = '') {
  const ctx = context(version);
  if (typeof query !== 'string' || query.length > 128) throw new HttpError(400, '查询内容无效');
  const term = query.trim().toLowerCase();
  const local = localPackages(ctx);
  const describe = pkg => ({
    name: pkg.name, description: pkg.description, revision: pkg.revision, managed: !!pkg.managed,
    dependencies: pkg.dependencies, installed: local.has(pkg.name), installable: !!pkg.installable,
    requiredBy: [...local.values()].filter(p => p.dependencies.includes(pkg.name)).map(p => p.name),
  });
  const installed = [...local.values()].map(describe)
    .sort((a, b) => Number(b.managed) - Number(a.managed) || a.name.localeCompare(b.name));
  const response = { version, year: ctx.year, installed, results: [], repository: '', total: 0 };
  if (!term) return response;
  const { entries, repository } = await indexFor(ctx);
  const score = pkg => pkg.name.toLowerCase() === term ? 0
    : pkg.files?.some(file => path.posix.basename(file).toLowerCase() === term) ? 1
    : pkg.name.toLowerCase().startsWith(term) ? 2 : pkg.name.toLowerCase().includes(term) ? 3
    : pkg.description.toLowerCase().includes(term) ? 4 : 5;
  const matches = [...entries.values()].map(pkg => ({ pkg, rank: score(pkg) }))
    .filter(row => row.rank < 5).sort((a, b) => a.rank - b.rank || a.pkg.name.localeCompare(b.pkg.name));
  return { ...response, total: matches.length, repository,
    results: matches.slice(0, 100).map(({ pkg }) => ({ ...describe(local.get(pkg.name) || pkg),
      providesFile: !!pkg.files?.some(file => path.posix.basename(file).toLowerCase() === term) })) };
}

function planInstall(requested, local, entries) {
  const plan = new Map();
  const visiting = new Set();
  let bytes = 0;
  function add(name) {
    if (visiting.has(name)) throw new HttpError(422, name + ' 存在循环依赖，无法独立管理');
    if (local.has(name) || plan.has(name)) return;
    const pkg = entries.get(name);
    if (!pkg) throw new HttpError(404, '此版本的 TeX Live 中找不到宏包 ' + name);
    if (!pkg.installable) throw new HttpError(422, name + ' 不属于可独立安装的纯 TeX 数据包，可能需要平台工具、脚本或额外配置');
    bytes += pkg.size;
    if (plan.size >= 100 || bytes > 256 * MIB) throw new HttpError(422, '本次宏包及依赖数量或体积过大，请分批安装');
    plan.set(name, pkg);
    visiting.add(name);
    pkg.dependencies.forEach(add);
    visiting.delete(name);
  }
  requested.forEach(add);
  return [...plan.values()];
}

function changePackages(ctx, local, options, apply) {
  return changeTree(ctx, options, async (temp, stage) => {
    await apply(temp, stage);
    fs.writeFileSync(path.join(stage, MANIFEST), JSON.stringify({ version: ctx.version,
      packages: [...local.values()].filter(p => p.managed) }));
  });
}

export async function installDesktopPackages(version, names, options = {}) {
  if (!Array.isArray(names) || !names.length || names.length > 50 || !names.every(validName)) {
    throw new HttpError(400, '请提供 1–50 个有效的 TeX Live 宏包名称');
  }
  options.signal?.throwIfAborted();
  await options.beforeInstall?.();
  const ctx = context(version);
  const local = localPackages(ctx);
  const packages = [...new Set(names)];
  if (packages.every(name => local.has(name))) {
    return { changed: false, version, packages, installed: [], repository: '', output: '所选宏包已安装' };
  }
  const { entries, repository } = await indexFor(ctx, options.signal);
  const plan = planInstall(packages, local, entries);
  await changePackages(ctx, local, options, async temp => {
    for (const [i, pkg] of plan.entries()) {
      options.signal?.throwIfAborted();
      await download(repository + '/archive/' + pkg.name + '.tar.xz', temp, i + '.tar.xz', pkg.size, options.signal);
    }
    fs.writeFileSync(path.join(temp, 'plan.json'), JSON.stringify(plan));
    await python(ctx, temp, options.signal, 'unpack');
    for (const { name, revision, description, dependencies, files } of plan) {
      local.set(name, { name, revision, description, dependencies, files, managed: true });
    }
  });
  const installed = plan.map(pkg => pkg.name);
  return { changed: true, version, packages, installed, repository, output: '已安装 ' + installed.join(', ') };
}

export async function removeDesktopPackage(version, name, options = {}) {
  if (!validName(name)) throw new HttpError(400, '宏包名称无效');
  options.signal?.throwIfAborted();
  const ctx = context(version);
  const local = localPackages(ctx);
  const pkg = local.get(name);
  if (!pkg) return { changed: false, version, name, output: '宏包未安装' };
  if (!pkg.managed) throw new HttpError(409, '不能卸载 TeX Live 自带的宏包');
  const requiredBy = [...local.values()].filter(p => p.name !== name && p.dependencies.includes(name));
  if (requiredBy.length) throw new HttpError(409, name + ' 仍被以下宏包依赖，' + requiredBy.map(p => p.name).join(', '));
  await changePackages(ctx, local, options, async (_, stage) => {
    for (const file of pkg.files) fs.unlinkSync(path.join(stage, file));
    local.delete(name);
  });
  return { changed: true, version, name, output: '已卸载 ' + name };
}
