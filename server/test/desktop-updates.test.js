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
  tag_name: 'v' + version, draft: false, prerelease: false, published_at: '2026-12-24T00:00:00Z',
  body: 'Update notes', assets: [{ name: filename, state: 'uploaded', size: bytes.length, digest: 'sha256:' + sha256,
    browser_download_url: projectUrl + '/releases/download/v' + version + '/' + filename }],
});
function setup(t, opts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const config = { root, currentVersion: '1.3.4', query: async () => release(), ...opts };
  return { config, update: createUpdater(config), target: path.join(root, 'updates', filename) };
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
  data.assets.unshift({ name: 'CoreLatex-Windows-x64.zip' }, { name: 'SHA256SUMS.txt' });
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
test('only accept stable releases with an uploaded, digest-pinned installer at the correct URL', async t => {
  for (const change of [
    r => r.draft = true, r => r.prerelease = true, r => r.tag_name = 'v2.0.0-beta',
    r => r.assets = [], r => r.assets[0].digest = null, r => r.assets[0].size = -1,
    r => r.assets[0].state = 'starter', r => r.assets[0].browser_download_url = 'https://example.org/test.exe',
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
  assert.equal(result.checkedAt, update.status().checkedAt);
  assert.throws(offline.start);
  assert.equal(createUpdater({ ...config, currentVersion: '1.3.10' }).status().available, false);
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
