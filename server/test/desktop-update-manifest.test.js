import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeUpdate } from '../../desktop/write-update.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const name = 'CoreLatex-Setup-x64.exe';
const bytes = Buffer.from([0x4d, 0x5a, 0, 0xff]);
const component = Buffer.from('optional component');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const desktop = path.join(root, 'desktop');
  const out = path.join(desktop, 'out');
  const services = path.join(root, 'server/src/services');
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(services, { recursive: true });
  for (const file of ['package.json', 'desktop/release-notes.json', 'desktop/write-update.mjs']) {
    fs.copyFileSync(new URL('../../' + file, import.meta.url), path.join(root, file));
  }
  fs.writeFileSync(path.join(services, 'desktopAssets.json'), JSON.stringify({
    example: { name: 'optional.zip', bytes: component.length, sha256: digest(component) },
  }));
  fs.writeFileSync(path.join(out, name), bytes);
  return { root, desktop, out, manifest: path.join(out, 'update.json'), sums: path.join(out, 'SHA256SUMS.txt') };
}

test('packaging writes UTF-8 update metadata and checksums for the installer alone', t => {
  const { root, desktop, out, manifest, sums } = fixture(t);
  fs.writeFileSync(path.join(out, 'optional.zip'), component);
  fs.writeFileSync(path.join(out, 'CoreLatex-Windows-x64.zip'), 'previous portable build');
  execFileSync(process.execPath, [path.join(desktop, 'write-update.mjs')], { cwd: root });
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
  const { releaseDate, notes } = JSON.parse(fs.readFileSync(path.join(desktop, 'release-notes.json')))[version];
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), {
    version, releaseDate, notes, installer: { name, size: bytes.length, sha256: digest(bytes) },
  });
  assert.equal(fs.readFileSync(sums, 'ascii'), digest(bytes).toUpperCase() + '  ' + name + '\n');
});

test('rebuilding uses the current installer and refuses stale release notes or invalid assets', async t => {
  const { root, desktop, out, manifest, sums } = fixture(t);
  await writeUpdate(desktop);
  const updated = Buffer.from('replacement installer');
  fs.writeFileSync(path.join(out, name), updated);
  await writeUpdate(desktop);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest)).installer,
    { name, size: updated.length, sha256: digest(updated) });

  async function failsWithoutMetadata(error) {
    fs.writeFileSync(manifest, 'old metadata');
    fs.writeFileSync(sums, 'old checksums');
    await assert.rejects(writeUpdate(desktop), error);
    assert.equal(fs.existsSync(manifest), false);
    assert.equal(fs.existsSync(sums), false);
  }
  fs.writeFileSync(path.join(out, name), '');
  await failsWithoutMetadata(/Empty release asset/);
  fs.writeFileSync(path.join(out, name), bytes);
  fs.writeFileSync(path.join(out, 'optional.zip'), Buffer.alloc(component.length));
  await failsWithoutMetadata(/Unexpected optional asset/);
  fs.unlinkSync(path.join(out, 'optional.zip'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"version":"99.0.0"}');
  await failsWithoutMetadata(/release-notes\.json/);
  const writeNotes = entry => fs.writeFileSync(path.join(desktop, 'release-notes.json'),
    JSON.stringify({ '99.0.0': entry }));
  writeNotes({ releaseDate: '2027-02-29', notes: ['新版本'] });
  await failsWithoutMetadata(/release-notes\.json/);
  writeNotes({ releaseDate: '2027-03-01', notes: [' '] });
  await failsWithoutMetadata(/release-notes\.json/);
  writeNotes({ releaseDate: '2027-03-01', notes: ['新版本'] });
  await writeUpdate(desktop);
  assert.equal(JSON.parse(fs.readFileSync(manifest)).version, '99.0.0');
});
