import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from '../util.js';

export const projectUrl = 'https://github.com/Loong-qin/CoreLatex-Desktop';
export const assetUrl = spec => projectUrl + '/releases/download/' + spec.tag + '/' + spec.name;

// Only application-selected GitHub release assets, including their HTTPS CDN
// redirects. Never forward credentials, proxy headers or project input.
export async function openAsset(address, offset, signal, method = 'GET') {
  let url = new URL(address);
  for (let i = 0; i < 6; i++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !(url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com')))
      throw new HttpError(422, '下载地址无效。');
    const headers = { 'Accept-Encoding': 'identity', 'User-Agent': 'CoreLatex-Desktop' };
    if (offset) headers.Range = 'bytes=' + offset + '-';
    const response = await fetch(url, { method, redirect: 'manual', headers, signal });
    const next = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !next) return response;
    await response.body?.cancel();
    url = new URL(next, url);
  }
  throw new HttpError(502, '下载重定向次数过多。');
}

export async function downloadVerified(spec, dest, job, signal) {
  const request = AbortSignal.timeout(1800000);
  const timeout = signal ? AbortSignal.any([signal, request]) : request;
  const start = job.received;
  let offset = 0;
  let hash = createHash('sha256');
  const file = await fs.promises.open(dest, 'wx');
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      timeout.throwIfAborted();
      try {
        const res = await openAsset(spec.url || assetUrl(spec), offset, timeout);
        if (res.status === 200 && offset) {
          await file.truncate(0);
          offset = 0;
          hash = createHash('sha256');
        }
        if (!(res.status === 200 || res.status === 206 &&
            res.headers.get('content-range')?.startsWith('bytes ' + offset + '-'))) {
          await res.body?.cancel();
          throw new Error('HTTP ' + res.status);
        }
        for await (const chunk of res.body) {
          timeout.throwIfAborted();
          if (offset + chunk.length > spec.bytes) throw new HttpError(422, '下载文件大小异常，已停止安装。');
          let written = 0;
          while (written < chunk.length) {
            const result = await file.write(chunk, written, chunk.length - written, offset + written);
            if (!result.bytesWritten) throw new HttpError(500, '无法写入下载文件。');
            written += result.bytesWritten;
          }
          hash.update(chunk);
          offset += chunk.length;
          job.received = start + offset;
        }
        if (offset === spec.bytes) break;
      } catch (e) {
        timeout.throwIfAborted();
        if (e instanceof HttpError) throw e;
        if (['ENOSPC','EPERM','EACCES','EIO'].includes(e.code)) throw new HttpError(409, '请检查数据目录权限和剩余磁盘空间。');
      }
      if (attempt < 3) await delay(600 * (attempt + 1), undefined, { signal: timeout });
    }
    if (offset !== spec.bytes) throw new HttpError(502, '下载未完成，请检查 GitHub 网络连接后重试。');
    if (hash.digest('hex') !== spec.sha256) throw new HttpError(422, '下载文件校验失败，已停止安装。请重新下载。');
  } finally { await file.close(); }
}

export async function extractZip(archive, tree, signal, strip = true) {
  const windows = process.env.SystemRoot;
  const system = path.join(windows, 'System32');
  const cwd = path.dirname(archive);
  await fs.promises.mkdir(tree);
  const args = ['-xf', archive, '-C', tree];
  if (strip) args.push('--strip-components', '1');
  const child = spawn(path.join(system, 'tar.exe'), args, { cwd, windowsHide: true, signal,
    stdio: 'ignore', env: { SystemRoot: windows, WINDIR: windows, PATH: system,
      TMP: cwd, TEMP: cwd, NoDefaultCurrentDirectoryInExePath: '1' } });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new HttpError(503, '解压失败。请检查数据盘空间、路径长度和 Windows tar 组件。')));
  });
}
