import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { HttpError } from '../util.js';
import { directory } from './desktopPackageTools.js';
import { assetUrl, downloadVerified, openAsset, projectUrl } from './desktopDownloads.js';

const source = 'https://raw.githubusercontent.com/Loong-qin/CoreLatex-Desktop/refs/tags/';
const releases = projectUrl + '/releases';
const headers = { 'User-Agent': 'CoreLatex-Desktop', 'Cache-Control': 'no-cache' };
const installer = 'CoreLatex-Setup-x64.exe';
const stable = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;
const invalid = () => new HttpError(502, '发布信息不完整或缺少已校验的 Windows x64 安装包，请稍后重试。');

export function newer(candidate, current) {
  if (!stable.test(candidate) || !stable.test(current)) return false;
  const previous = current.split('.').map(Number);
  for (const [i, n] of candidate.split('.').map(Number).entries()) {
    if (n !== previous[i]) return n > previous[i];
  }
  return false;
}

function release(data, current) {
  const latestVersion = data?.version;
  if (typeof latestVersion !== 'string' || !stable.test(latestVersion)) throw invalid();
  const tag = 'v' + latestVersion;
  const available = newer(latestVersion, current);
  const info = { latestVersion, available, releaseUrl: releases + '/tag/' + tag, notes: '', publishedAt: null };
  if (!available) return { info };
  const asset = data.installer;
  if (asset?.name !== installer || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 2 ** 31 ||
      typeof asset.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(asset.sha256)) throw invalid();
  if (data.notes !== undefined || data.releaseDate !== undefined) {
    const { notes, releaseDate } = data;
    if (!Array.isArray(notes) || !notes.length || notes.length > 100 ||
        notes.some(note => typeof note !== 'string' || !note.trim()) ||
        typeof releaseDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate) ||
        !Number.isFinite(Date.parse(releaseDate))) throw invalid();
    info.publishedAt = new Date(releaseDate).toISOString();
    info.notes = notes.map(note => '• ' + note).join('\n');
    if (!info.publishedAt.startsWith(releaseDate) || info.notes.length > 12000) throw invalid();
  }
  // Only the pinned tag and our fixed filename determine the download URL.
  return { info, spec: { tag, name: installer, bytes: asset.size, sha256: asset.sha256.toLowerCase() } };
}

async function readLimited(res, limit) {
  const parts = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > limit) throw invalid();
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString('utf8');
}

// GitHub also publishes a digest for each asset on the release page. Use it
// only if the tagged source is unreachable, never to override bad metadata.
async function publicInstaller(tag) {
  const signal = AbortSignal.timeout(18000);
  const page = await fetch(releases + '/expanded_assets/' + tag, { headers, signal, redirect: 'error' });
  if (page.status !== 200) {
    await page.body?.cancel();
    throw invalid();
  }
  const address = assetUrl({ tag, name: installer });
  const href = 'href="' + new URL(address).pathname + '"';
  const html = await readLimited(page, 256 * 1024);
  const entries = html.split(/<li\b/i).slice(1).map(item => item.split('</li>')[0])
    .filter(item => item.includes(href));
  if (entries.length !== 1) throw invalid();
  const digests = [...entries[0].matchAll(/>\s*sha256:([a-f0-9]{64})\s*</gi)];
  if (digests.length !== 1) throw invalid();
  const head = await openAsset(address, 0, signal, 'HEAD');
  await head.body?.cancel();
  if (head.status !== 200) throw invalid();
  return { name: installer, size: Number(head.headers.get('content-length')), sha256: digests[0][1] };
}

// Resolve GitHub's public stable-release redirect once, so a concurrent
// publication cannot mix versions. Current installs need just this one call.
async function publicRelease(currentVersion) {
  const latest = releases + '/latest';
  const response = await fetch(latest, { headers, signal: AbortSignal.timeout(12000), redirect: 'manual' });
  await response.body?.cancel();
  const location = response.headers.get('location');
  if (![301, 302, 303, 307, 308].includes(response.status) || !location) throw new Error('No release redirect');
  const url = new URL(location, latest);
  const tag = url.pathname.split('/').at(-1);
  const version = tag.slice(1);
  if (!tag.startsWith('v') || !stable.test(version) || url.href !== releases + '/tag/' + tag) throw invalid();
  if (!newer(version, currentVersion)) return { version };

  const res = await fetch(source + tag + '/desktop/update.json', {
    headers, signal: AbortSignal.timeout(10000), redirect: 'error',
  }).catch(() => null);
  if (res?.status !== 200) {
    await res?.body?.cancel();
    return { version, installer: await publicInstaller(tag) };
  }
  let data;
  try {
    data = JSON.parse(await readLimited(res, 96 * 1024));
  } catch {
    throw invalid();
  }
  if (data?.version !== version || !data.notes || !data.releaseDate) throw invalid();
  return data;
}

async function verified(file, spec) {
  const info = await fs.promises.lstat(file).catch(() => null);
  if (!info?.isFile() || info.size !== spec.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === spec.sha256;
}

export function createUpdater({ currentVersion, root = DATA_DIR, query = () => publicRelease(currentVersion), download = downloadVerified }) {
  if (!stable.test(currentVersion)) throw new Error('无效的桌面版本号');
  const dir = () => directory(root, 'updates');
  const target = () => path.join(dir(), installer);
  const cache = () => path.join(dir(), 'latest.json');
  const state = { currentVersion, latestVersion: null, available: false,
    releaseUrl: projectUrl + '/releases', notes: '', publishedAt: null, state: 'idle', error: '', received: 0, total: 0 };
  const status = () => ({ ...state });
  let checking, transfer, controller, spec;
  // Disk metadata can restore the notification, never authorize an executable.
  try {
    // Only remove abandoned partial files with this updater's exact names.
    const folder = dir();
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile() && /^CoreLatex-Setup-x64\.exe\.[0-9a-f-]{36}\.part$/.test(entry.name)) {
        try { fs.unlinkSync(path.join(folder, entry.name)); } catch {}
      }
    }
    const file = cache();
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size < 128 * 1024) {
      const { version } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof version === 'string' && stable.test(version)) {
        Object.assign(state, { latestVersion: version, available: newer(version, currentVersion),
          releaseUrl: projectUrl + '/releases/tag/v' + version });
      }
    }
  } catch { /* First run or corrupt cache. Check online as usual. */ }

  async function refresh() {
    const wasReady = state.state === 'ready';
    Object.assign(state, { state: 'checking', error: '' });
    try {
      const result = release(await query(), currentVersion);
      const ready = result.spec && await verified(target(), result.spec);
      spec = result.spec;
      Object.assign(state, result.info, { total: spec?.bytes || 0,
        received: ready ? spec.bytes : 0, state: ready ? 'ready' : spec ? 'available' : 'current' });
      try {
        const tmp = cache() + '.' + randomUUID();
        fs.writeFileSync(tmp, JSON.stringify({ version: state.latestVersion }), { flag: 'wx' });
        fs.renameSync(tmp, cache());
        if (!spec) fs.unlinkSync(target());
      } catch { /* A read-only cache must not suppress a live result. */ }
    } catch (e) {
      state.state = wasReady ? 'ready' : 'error';
      state.error = e instanceof HttpError ? e.message : '无法连接 GitHub，请检查网络后重试。';
    }
    return status();
  }

  function check() {
    if (transfer) return Promise.resolve(status());
    return checking ||= refresh().finally(() => { checking = undefined; });
  }

  async function receive(signal) {
    let temp;
    try {
      temp = target() + '.' + randomUUID() + '.part';
      await download(spec, temp, state, signal);
      signal.throwIfAborted();
      fs.renameSync(temp, target());
      state.state = 'ready';
    } catch (e) {
      state.state = signal.aborted ? 'available' : 'error';
      state.error = signal.aborted ? '' : e instanceof HttpError ? e.message : '下载未完成，请检查网络和磁盘空间后重试。';
      state.received = 0;
    } finally {
      if (temp) await fs.promises.unlink(temp).catch(() => {});
    }
  }

  function start() {
    if (transfer || state.state === 'ready') return status();
    if (!spec || checking) throw new HttpError(409, '请先检查可安装更新。');
    Object.assign(state, { state: 'downloading', error: '', received: 0 });
    controller = new AbortController();
    transfer = receive(controller.signal).finally(() => { transfer = controller = undefined; });
    return status();
  }

  async function cancel() {
    controller?.abort();
    await transfer;
    return status();
  }

  async function installerHash() {
    if (state.state !== 'ready' || !spec) throw new HttpError(409, '没有可安装的更新。');
    const expected = spec;
    if (!(await verified(target(), expected)) || expected !== spec || state.state !== 'ready') {
      if (expected === spec && state.state === 'ready') Object.assign(state, {
        state: 'error', received: 0, error: '安装包已更改，请重新下载。' });
      throw new HttpError(409, '请重新检查并下载更新。');
    }
    return expected.sha256;
  }

  return { status, check, start, cancel, installerHash, busy: () => !!transfer };
}
