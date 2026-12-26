// Emulate the desktop service protocol and both redirected streams on shutdown.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const file = path.join(process.env.CORELATEX_DATA_DIR, 'updates', 'CoreLatex-Setup-x64.exe');
const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const server = http.createServer((req, res) => {
  if (req.method !== 'GET' || req.url !== '/api/desktop/updates/installer' ||
      req.headers['x-corelatex-window'] !== 'test-window') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': hash.length, Connection: 'close' });
  res.end(hash);
});
server.listen(0, '127.0.0.1', () => console.log('READY ' + server.address().port + ' test-window'));
process.stdin.on('end', () => server.close(() => {
  console.log('Closing stdout');
  console.error('Closing stderr');
}));
process.stdin.resume();
