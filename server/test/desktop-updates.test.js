import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createUpdater, newer } from '../src/services/desktopUpdates.js';
import { downloadVerified, projectUrl } from '../src/services/desktopDownloads.js';

const filename = 'CoreLatex-Setup-x64.exe';
const bytes = Buffer.from('installer test data');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const release = (version = '1.3.10') => ({
  version, releaseDate: '2026-12-24', notes: ['Update notes'],
  installer: { name: filename, size: bytes.length, sha256 },
});
function setup(t, opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = { root, currentVersion: '1.3.4', query: async () => release(), ...opts };
  return { config, update: createUpdater(config), target: path.join(root, 'updates', filename) };
}
async function readyInstaller(t) {
  const query = t.mock.fn(async () => release());
  const { update, target } = setup(t, { query });
  fs.writeFileSync(target, bytes);
  assert.equal((await update.check()).state, 'ready');
  return { update, target, query };
}
async function finish(update) {
  for (let i = 0; i < 300 && update.busy(); i++) await delay(10);
  assert.equal(update.busy(), false);
  return update.status();
}

test('Windows package, installer, host and updater identify the same release', () => {
  const read = relative => fs.readFileSync(new URL('../../' + relative, import.meta.url), 'utf8');
  const { version } = JSON.parse(read('package.json'));
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.ok(read('server/src/desktop.js').includes(`currentVersion: '${version}'`));
  assert.ok(read('desktop/app.manifest').includes(`assemblyIdentity version="${version}.0"`));
  assert.ok(read('desktop/Locations.cs').includes(`ReleaseVersion = "${version}"`));
  assert.ok(read('desktop/Windows.md').startsWith(`# CoreLatex ${version} Windows`));
  const setup = read('desktop/setup.nsi');
  assert.ok(setup.includes(`VIProductVersion "${version}.0"`));
  for (const field of ['ProductVersion', 'FileVersion', 'DisplayVersion']) {
    assert.ok(setup.includes(`"${field}" "${version}"`), field);
  }
});

test('an app-only release updates the previous version without republishing optional components', async t => {
  const data = release('1.3.5');
  const { update, config } = setup(t, { query: async () => data });
  const available = await update.check();
  assert.equal(available.state, 'available');
  assert.equal(available.latestVersion, '1.3.5');
  assert.equal(available.total, bytes.length);
  const installed = createUpdater({ ...config, currentVersion: available.latestVersion });
  assert.equal(installed.status().available, false);
  assert.equal((await installed.check()).state, 'current');
});

test('compare numeric stable versions without downgrades', async t => {
  assert.equal(newer('1.3.10', '1.3.9'), true);
  assert.equal(newer('2.0.0', '1.9.9'), true);
  for (const v of ['1.3.4','1.2.8','1.3.5-rc.0','v1.3.5','1.3.05','01.4.0','1.3.5/..'])
    assert.equal(newer(v, '1.3.4'), false);
  const { update } = setup(t, { query: async () => release('1.3.3') });
  assert.equal((await update.check()).state, 'current');
  assert.throws(update.start);
});
test('accept only stable versions and complete installer metadata', async t => {
  for (const change of [
    r => r.version = 'v2.0.0-beta', r => r.version = ['1.3.6'], r => r.installer = null,
    r => r.installer.name = 'other.exe', r => r.installer.sha256 = null, r => r.installer.sha256 = 'z'.repeat(64),
    r => r.installer.size = -1, r => r.installer.size = 1.5, r => r.installer.size = 2 ** 31 + 1,
    r => r.releaseDate = '2026-02-30', r => r.notes = [''], r => r.notes = ['x'.repeat(12000)],
  ]) {
    const data = release();
    change(data);
    const { update } = setup(t, { query: async () => data });
    assert.equal((await update.check()).state, 'error');
    assert.throws(update.start);
    await assert.rejects(update.installerHash());
  }
});
test('merge checks, restore badge offline, clear after upgrade, and never trust disk metadata for installation', async t => {
  let queries = 0;
  const { update, config } = setup(t, { query: async () => { queries++; return release(); } });
  await Promise.all([update.check(), update.check()]);
  assert.equal(queries, 1);
  const offline = createUpdater({ ...config, query: async () => { throw Error('offline'); } });
  assert.equal(offline.status().available, true);
  const result = await offline.check();
  assert.equal(result.state, 'error');
  assert.equal(result.available, true);
  assert.equal('checkedAt' in result, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(config.root, 'updates', 'latest.json'))), { version: '1.3.10' });
  assert.throws(offline.start);
  assert.equal(createUpdater({ ...config, currentVersion: '1.3.10' }).status().available, false);
});
const latest = projectUrl + '/releases/latest';
const tagPage = projectUrl + '/releases/tag/v1.3.6';
const raw = 'https://raw.githubusercontent.com/Loong-qin/CoreLatex-Desktop/refs/tags/v1.3.6/desktop/update.json';
const assets = projectUrl + '/releases/expanded_assets/v1.3.6';
const exe = projectUrl + '/releases/download/v1.3.6/' + filename;
const row = '<li><a href="' + new URL(exe).pathname + '">EXE</a><span>sha256:' + sha256 + '</span></li>';

test('check, download and verify via the tagged manifest without REST, credentials or a portable package', async t => {
  const { update, target } = setup(t, { query: undefined });
  const checks = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    checks.push([String(url), options.method || 'GET']);
    assert.ok(['manual', 'error'].includes(options.redirect));
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    switch (String(url)) {
      case latest: return Response.redirect(tagPage);
      case raw: {
        const data = release('1.3.6');
        data.installer.url = 'https://example.org/ignored.exe';
        return Response.json(data);
      }
      case exe: return Response.redirect('https://release-assets.githubusercontent.com/example/installer');
      case 'https://release-assets.githubusercontent.com/example/installer': return new Response(bytes);
      default: throw new Error('Unexpected address');
    }
  });
  const state = await update.check();
  assert.equal(state.state, 'available');
  assert.equal(state.latestVersion, '1.3.6');
  assert.equal(state.total, bytes.length);
  assert.equal(state.releaseUrl, tagPage);
  assert.equal(state.notes, '• Update notes');
  assert.equal(state.publishedAt, '2026-12-24T00:00:00.000Z');
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(checks, [[latest, 'GET'], [raw, 'GET']]);
  update.start();
  assert.equal((await finish(update)).state, 'ready');
  assert.equal(await update.installerHash(), sha256);
  assert.equal(checks[2][0], exe);
});

test('a current install only follows the public latest release pointer', async t => {
  const { update } = setup(t, { currentVersion: '1.3.6', query: undefined });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return Response.redirect(tagPage);
  });
  assert.equal((await update.check()).state, 'current');
  assert.deepEqual(calls, [latest]);
  assert.throws(update.start);
});

test('unreachable source falls back to the exact installer row and the size from GitHub', async t => {
  for (const failure of ['offline', 404, 503]) {
    const { update } = setup(t, { query: undefined });
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      calls.push([String(url), options.method || 'GET']);
      if (url === latest) return Response.redirect(tagPage);
      if (url === raw) {
        if (failure === 'offline') throw new TypeError('offline');
        return new Response(null, { status: failure });
      }
      if (url === assets) return new Response(row.replace(filename, 'other.exe').replace(sha256, '0'.repeat(64)) + row);
      if (String(url) === exe) return Response.redirect('https://release-assets.githubusercontent.com/example/installer');
      if (options.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(bytes.length) } });
      return new Response(bytes);
    });
    const state = await update.check();
    assert.equal(state.state, 'available');
    assert.equal(state.total, bytes.length);
    assert.equal(state.notes, '');
    assert.deepEqual(calls.slice(0, 4), [[latest, 'GET'], [raw, 'GET'], [assets, 'GET'], [exe, 'HEAD']]);
    assert.equal(calls[4][1], 'HEAD');
    update.start();
    assert.equal((await finish(update)).state, 'ready');
    assert.equal(await update.installerHash(), sha256);
  }
});

test('a malformed or mismatched manifest cannot authorize an install or trigger a fallback', async t => {
  const data = release('1.3.6');
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const body of ['{', 'x'.repeat(96 * 1024 + 1), JSON.stringify(release('1.3.7')),
    JSON.stringify({ ...data, notes: null }), JSON.stringify({ ...data, installer: { ...data.installer, sha256: null } })]) {
    const { update } = setup(t, { query: undefined });
    const calls = [];
    fetch.mock.mockImplementation(async url => {
      calls.push(url);
      if (url === latest) return Response.redirect(tagPage);
      return new Response(body);
    });
    assert.equal((await update.check()).state, 'error');
    assert.deepEqual(calls, [latest, raw]);
    assert.throws(update.start);
  }
});

test('reject foreign and preview tags, redirects, ambiguous or missing digests and invalid lengths', async t => {
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const [tag, html, size] of [
    ['https://github.com/other/repo/releases/tag/v1.3.6', row, '10'],
    [tagPage + '-rc', row, '10'], [tagPage + '?test', row, '10'],
    [tagPage, row, 'redirect'], [tagPage, row.replace(filename, 'other.exe'), '10'],
    [tagPage, row + row, '10'], [tagPage, row.replace('</li>', '<b>sha256:' + sha256 + '</b></li>'), '10'],
    [tagPage, row.replace(sha256, '') + row.replace(filename, 'other.exe'), '10'],
    [tagPage, 'x'.repeat(256 * 1024) + row, '10'], [tagPage, row, '0'], [tagPage, row, '9000000000'],
  ]) {
    const { update } = setup(t, { query: undefined });
    fetch.mock.mockImplementation(async url => {
      if (url === latest) return Response.redirect(tag);
      if (url === raw) return new Response(null, { status: 404 });
      if (url === assets) return new Response(html);
      if (size === 'redirect') return Response.redirect('https://example.org/installer.exe');
      return new Response(null, { headers: { 'content-length': size } });
    });
    assert.equal((await update.check()).state, 'error');
    assert.throws(update.start);
    await assert.rejects(update.installerHash());
  }
});
test('download on request only, revalidate on restart and reject replacement before launch', async t => {
  const { update, config, target } = setup(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  await update.check();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(update.start().state, 'downloading');
  update.start();
  assert.equal((await finish(update)).state, 'ready');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await update.installerHash(), sha256);
  const restart = createUpdater(config);
  await assert.rejects(restart.installerHash());
  assert.equal((await restart.check()).state, 'ready');
  fs.writeFileSync(target, Buffer.alloc(bytes.length));
  await assert.rejects(restart.installerHash());
  assert.equal(restart.status().state, 'error');
  assert.equal(restart.status().available, true);
});
test('a burst of checks cannot replace the ready target while the host is verifying it', async t => {
  const { update, query } = await readyInstaller(t);
  const reads = t.mock.method(fs, 'createReadStream');
  const first = update.installerHash();
  const second = update.installerHash();
  const busy = update.busy();
  const checks = Array.from({ length: 10 }, () => update.check());
  const [hash, again, results] = await Promise.all([first, second, Promise.all(checks)]);
  assert.equal(hash, sha256);
  assert.equal(again, sha256);
  assert.equal(reads.mock.callCount(), 1);
  assert.ok(results.every(result => result.state === 'ready'));
  assert.equal(query.mock.callCount(), 1);
  assert.equal(busy, true);
  assert.equal(update.busy(), false);
  assert.equal((await update.check()).state, 'ready');
  assert.equal(query.mock.callCount(), 2);
});
test('installation waits for an earlier refresh of the same installer and checks the file again', async t => {
  const { update, query } = await readyInstaller(t);
  const refresh = Promise.withResolvers();
  const reads = t.mock.method(fs, 'createReadStream');
  query.mock.mockImplementationOnce(() => refresh.promise);
  const checking = update.check();
  const installing = update.installerHash();
  const checkingAgain = update.check();
  assert.throws(update.start, { status: 409 });
  const data = release();
  data.notes = ['New release notes'];
  data.installer.sha256 = sha256.toUpperCase();
  refresh.resolve(data);
  const [info, hash, again] = await Promise.all([checking, installing, checkingAgain]);
  assert.equal(hash, sha256);
  assert.equal(info.state, 'ready');
  assert.equal(info.notes, '• New release notes');
  assert.deepEqual(again, info);
  assert.equal(query.mock.callCount(), 2);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(update.busy(), false);
});
test('a refresh cannot authorize an install that was not ready before it or is no longer offered', async t => {
  const query = t.mock.fn(async () => release());
  const { update, target } = setup(t, { query });
  assert.equal((await update.check()).state, 'available');
  fs.writeFileSync(target, bytes);
  const found = update.check();
  await assert.rejects(update.installerHash(), { status: 409 });
  assert.equal((await found).state, 'ready');
  query.mock.mockImplementationOnce(async () => release('1.3.4'));
  const withdrawn = update.check();
  await assert.rejects(update.installerHash(), { status: 409 });
  assert.equal((await withdrawn).state, 'current');
  assert.equal(update.status().available, false);
  assert.equal(fs.existsSync(target), false);
});
test('a pending install cannot switch to a newly verified version or a replacement with the same version', async t => {
  for (const sameVersion of [false, true]) {
    const { update, query, target } = await readyInstaller(t);
    const data = release(sameVersion ? '1.3.10' : '1.3.11');
    query.mock.mockImplementationOnce(async () => data);
    const checking = update.check();
    const rejected = assert.rejects(update.installerHash(), { status: 409 });
    if (sameVersion) {
      const replacement = Buffer.alloc(bytes.length, 1);
      data.installer.sha256 = createHash('sha256').update(replacement).digest('hex');
      fs.writeFileSync(target, replacement);
    }
    const info = await checking;
    await rejected;
    assert.equal(info.state, 'ready');
    assert.equal(info.latestVersion, data.version);
    assert.equal(update.busy(), false);
    assert.equal(await update.installerHash(), data.installer.sha256);
  }
});
test('a failed refresh cannot keep an obsolete install or download authorization', async t => {
  for (const failed of [async () => { throw new Error('offline'); }, async () => ({ ...release(), installer: null })]) {
    const { update, query } = await readyInstaller(t);
    query.mock.mockImplementationOnce(failed);
    const checking = update.check();
    const rejected = assert.rejects(update.installerHash(), { status: 409 });
    const info = await checking;
    await rejected;
    assert.equal(info.state, 'error');
    assert.ok(info.error);
    assert.equal(info.total, 0);
    assert.equal(info.available, true);
    assert.throws(update.start, { status: 409 });
    await assert.rejects(update.installerHash(), { status: 409 });
    assert.equal((await update.check()).state, 'ready');
    assert.equal(await update.installerHash(), sha256);
  }
});
test('missing and unreadable installers invalidate ready state and allow a retry', async t => {
  for (const missing of [true, false]) {
    const { update, target } = await readyInstaller(t);
    if (missing) fs.unlinkSync(target);
    else t.mock.method(fs, 'createReadStream', () => { throw new Error('read failed'); }, { times: 1 });
    await assert.rejects(update.installerHash(), { status: 409 });
    assert.equal(update.busy(), false);
    assert.equal(update.status().state, 'error');
    assert.equal(update.status().received, 0);
    assert.ok(update.status().error);
    t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
    assert.equal(update.start().state, 'downloading');
    assert.equal((await finish(update)).state, 'ready');
    assert.equal(await update.installerHash(), sha256);
  }
});
test('checks and duplicate downloads do not interrupt a transfer or authorize a partial file', async t => {
  const query = t.mock.fn(async () => release());
  const { update } = setup(t, { query });
  const response = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, 'fetch', () => response.promise);
  await update.check();
  assert.equal(update.start().state, 'downloading');
  assert.equal(update.start().state, 'downloading');
  assert.equal((await update.check()).state, 'downloading');
  await assert.rejects(update.installerHash(), { status: 409 });
  response.resolve(new Response(bytes));
  assert.equal((await finish(update)).state, 'ready');
  assert.equal(query.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await update.installerHash(), sha256);
});
test('reject corrupt assets, clean partial data, allow retry and cancellation', async t => {
  const { update, target } = setup(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.alloc(bytes.length)));
  await update.check();
  update.start();
  assert.match((await finish(update)).error, /校验失败/);
  assert.equal(fs.existsSync(target), false);
  fetch.mock.mockImplementation(async (_url, {signal}) => delay(2000, undefined, {signal}));
  update.start();
  await delay(20);
  assert.equal((await update.cancel()).state, 'available');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['latest.json']);
  fetch.mock.mockImplementation(async () => new Response(bytes));
  update.start();
  assert.equal((await finish(update)).state, 'ready');
});
test('resume an interrupted stream from the last written byte and reject untrusted redirects', async t => {
  const { target } = setup(t);
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    if (!headers.Range) return new Response(bytes.subarray(0, 4));
    assert.equal(headers.Range, 'bytes=4-');
    return new Response(bytes.subarray(4), { status: 206, headers: { 'content-range': 'bytes 4-18/19' } });
  });
  const spec = { tag: 'v1.3.10', name: filename, bytes: bytes.length, sha256 };
  await downloadVerified(spec, target, { received: 0 });
  assert.deepEqual(fs.readFileSync(target), bytes);
  fetch.mock.mockImplementation(async () => Response.redirect('https://example.org/untrusted'));
  await assert.rejects(downloadVerified(spec, target + '.part', { received: 0 }), /地址无效/);
});
