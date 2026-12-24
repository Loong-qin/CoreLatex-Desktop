import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { HttpError } from '../util.js';
import { directory } from './desktopPackageTools.js';
import { downloadVerified, projectUrl } from './desktopDownloads.js';

const latest = 'https://api.github.com/repos/Loong-qin/CoreLatex-Desktop/releases/latest';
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
  const tag = data?.tag_name;
  if (typeof tag !== 'string' || !tag.startsWith('v') || !stable.test(tag.slice(1)) ||
      data.draft !== false || data.prerelease !== false) throw invalid();
  const latestVersion = tag.slice(1);
  const available = newer(latestVersion, current);
  const info = { latestVersion, available, releaseUrl: projectUrl + '/releases/tag/' + tag,
    notes: typeof data.body === 'string' ? data.body.slice(0, 12000) : '',
    publishedAt: Number.isFinite(Date.parse(data.published_at)) ? new Date(data.published_at).toISOString() : null };
  if (!available) return { info };
  const asset = data.assets?.find(a => a.name === installer && a.state === 'uploaded');
  if (!asset || asset.browser_download_url !== projectUrl + '/releases/download/' + tag + '/' + installer ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 2 ** 31 ||
      !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) throw invalid();
  return { info, spec: { tag, name: installer, bytes: asset.size, sha256: asset.digest.slice(7) } };
}

async function fetchRelease() {
  const res = await fetch(latest, { redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CoreLatex-Desktop', 'Cache-Control': 'no-cache' } });
  if (!res.ok) {
    await res.body?.cancel();
    if ([403, 429].includes(res.status)) throw new HttpError(429, 'GitHub 暂时限制了检查频率，请稍后再试。');
    throw new HttpError(502, '无法获取 GitHub 更新信息（HTTP ' + res.status + '），请稍后重试。');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > 1024 ** 2) throw invalid();
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function verified(file, spec) {
  const info = await fs.promises.lstat(file).catch(() => null);
  if (!info?.isFile() || info.size !== spec.bytes) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === spec.sha256;
}

export function createUpdater({ currentVersion, root = DATA_DIR, query = fetchRelease, download = downloadVerified }) {
  if (!stable.test(currentVersion)) throw new Error('无效的桌面版本号');
  const dir = () => directory(root, 'updates');
  const target = () => path.join(dir(), installer);
  const cache = () => path.join(dir(), 'latest.json');
  const state = { currentVersion, latestVersion: null, checkedAt: null, available: false,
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
      const { version, checkedAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof version === 'string' && stable.test(version) && Number.isFinite(Date.parse(checkedAt))) {
        Object.assign(state, { latestVersion: version, available: newer(version, currentVersion), checkedAt,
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
      Object.assign(state, result.info, { checkedAt: new Date().toISOString(), total: spec?.bytes || 0,
        received: ready ? spec.bytes : 0, state: ready ? 'ready' : spec ? 'available' : 'current' });
      try {
        const tmp = cache() + '.' + randomUUID();
        fs.writeFileSync(tmp, JSON.stringify({ version: state.latestVersion, checkedAt: state.checkedAt }), { flag: 'wx' });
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
