import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

async function measure(out, name) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(path.join(out, name))) {
    hash.update(chunk);
    size += chunk.length;
  }
  if (!size) throw new Error('Empty release asset: ' + name);
  return { name, size, sha256: hash.digest('hex') };
}

export async function writeUpdate(desktop = import.meta.dirname) {
  const read = file => JSON.parse(fs.readFileSync(path.join(desktop, file), 'utf8').replace(/^\uFEFF/, ''));
  const out = path.join(desktop, 'out');
  const manifest = path.join(out, 'update.json');
  const sums = path.join(out, 'SHA256SUMS.txt');
  fs.rmSync(manifest, { force: true });
  fs.rmSync(sums, { force: true });

  const { version } = read('../package.json');
  const { releaseDate, notes } = read('release-notes.json')[version] ?? {};
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d{0,6})(?:\.(?:0|[1-9]\d{0,6})){2}$/.test(version) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate) || !Number.isFinite(Date.parse(releaseDate)) ||
      new Date(releaseDate).toISOString().slice(0, 10) !== releaseDate ||
      !Array.isArray(notes) || !notes.length || notes.length > 100 ||
      notes.some(note => typeof note !== 'string' || !note.trim()) ||
      notes.map(note => '• ' + note).join('\n').length > 12000) {
    throw new Error('Missing or invalid release-notes.json entry for version ' + version);
  }

  const installer = await measure(out, 'CoreLatex-Setup-x64.exe');
  if (installer.size > 2 ** 31) throw new Error('Installer exceeds the desktop update size limit');
  // Optional components can still be present from an earlier build. Verify
  // them without listing those separately published files in this release.
  for (const asset of Object.values(read('../server/src/services/desktopAssets.json'))) {
    if (!fs.existsSync(path.join(out, asset.name))) continue;
    const file = await measure(out, asset.name);
    if (file.size !== asset.bytes || file.sha256 !== asset.sha256.toLowerCase()) {
      throw new Error('Unexpected optional asset: ' + asset.name);
    }
  }

  const json = JSON.stringify({ version, releaseDate, notes, installer }, null, 2) + '\n';
  fs.writeFileSync(sums, installer.sha256.toUpperCase() + '  ' + installer.name + '\n', 'ascii');
  fs.writeFileSync(manifest, json, 'utf8');
}

if (import.meta.main) await writeUpdate();
