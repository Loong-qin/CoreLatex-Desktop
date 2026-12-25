import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('closing immediately after an update check lets the desktop runtime drain pending callbacks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-shutdown-'));
  const { version } = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  // Keep this test offline. beforeExit is observable only when Node gets to
  // finish the event loop, not when the HTTP close callback forces an exit.
  const preload = `
    globalThis.fetch = async () => Response.redirect(
      'https://github.com/Loong-qin/CoreLatex-Desktop/releases/tag/v${version}');
    process.once('beforeExit', () => process.stdout.write('DRAINED\\n'));
  `;
  const child = spawn(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(preload),
    fileURLToPath(new URL('../src/index.js', import.meta.url)),
  ], {
    windowsHide: true,
    env: { ...process.env, PORT: '0', CORELATEX_DESKTOP: '1', CORELATEX_DATA_DIR: root },
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await closed;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  let drained = false;
  lines.on('line', line => { if (line === 'DRAINED') drained = true; });
  const signal = AbortSignal.timeout(30000);
  const [ready] = await Promise.race([once(lines, 'line', { signal }), closed.then(() => [])]);
  const [, port, key] = /^READY (\d+) ([0-9a-f]+)$/.exec(ready) || [];
  assert.ok(key, stderr);
  const check = await fetch(`http://127.0.0.1:${port}/api/desktop/updates/check`, {
    method: 'POST', headers: { 'x-corelatex-window': key }, signal,
  });
  assert.equal((await check.json()).state, 'current');
  child.stdin.end();
  const [code] = await Promise.race([closed, once(signal, 'abort').then(() => [])]);
  assert.equal(code, 0, stderr);
  assert.ok(drained, 'desktop service forced an exit before Node could finish cleanup');
});
