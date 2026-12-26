import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DATA_DIR, DB_PATH, ensureDataDirs } from './config.js';
import { getDb } from './db.js';
import { publicUser } from './auth.js';
import { usageForUserAsync } from './quotas.js';
import { asyncHandler, sendCancellableJson } from './util.js';
import { maintenanceStatus } from './services/maintenance.js';
import { managingTex } from './services/desktopTexInstall.js';
import { startTool, toolState, toolsBusy } from './services/desktopTools.js';
import { createUpdater } from './services/desktopUpdates.js';
import { managingPython } from './services/desktopPythonPackages.js';

// Desktop files must never be opened on top of a server database. Check the
// marker before getDb() can perform migrations, even on the first launch.
export function prepareDesktop() {
  ensureDataDirs();
  const marker = path.join(DATA_DIR, '.corelatex-desktop');
  if (!fs.existsSync(marker)) {
    if (fs.existsSync(DB_PATH) || fs.readdirSync(path.join(DATA_DIR, 'projects')).length) {
      throw new Error('桌面版需要独立的数据目录，不能直接打开服务器数据。');
    }
    fs.writeFileSync(marker, '1\n', { flag: 'wx' });
  }
  const db = getDb();
  return db.transaction(() => {
    const users = db.prepare('SELECT * FROM users LIMIT 2').all();
    if (users.length > 1 || (users.length && (users[0].username !== 'local' || users[0].role !== 'user'))) {
      throw new Error('桌面数据目录内存在非本地账号。');
    }
    // The existing schema uses an owner for preferences and project history.
    // This row has no usable password, credentials or administrative access.
    if (!users.length) db.prepare("INSERT INTO users (username,password_hash,display_name,role,project_quota,storage_quota_bytes,compile_seconds_quota) VALUES ('local','!','本机','user',-1,-1,-1)").run();
    const user = db.prepare("SELECT * FROM users WHERE username='local'").get();
    db.prepare('INSERT OR IGNORE INTO settings(user_id,agent_config) VALUES (?,?)')
      .run(user.id, JSON.stringify({ allowRunScripts: false }));
    return user;
  }).immediate();
}

// The host reads the one-launch capability through an inherited pipe. It is
// never stored in a browser URL, localStorage, environment variable or cookie.
export function desktopSession() {
  return { user: prepareDesktop(), key: randomBytes(32).toString('hex') };
}

export function mountDesktop(app, session) {
  if (!session?.key || !session?.user) throw new Error('缺少桌面会话');
  app.use((req, res, next) => {
    const host = '127.0.0.1:' + req.socket.localPort;
    if (req.headers.host !== host || req.headers['x-corelatex-window'] !== session.key ||
        (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
      return res.sendStatus(403);
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    req.user = session.user;
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Project-supplied HTML and SVG are data, never another application page.
    res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:");
    next();
  });
  app.get('/api/auth/me', asyncHandler(async (req, res) => {
    await sendCancellableJson(res, async signal => ({
      user: publicUser(session.user),
      usage: req.query.summary === '1' ? undefined : await usageForUserAsync(session.user, { signal }),
    }));
  }));
  const update = createUpdater({ currentVersion: '1.3.11' });
  const base = '/api/desktop/updates';
  app.get(base, (_req, res) => res.json(update.status()));
  app.post(base + '/check', asyncHandler(async (_req, res) => res.json(await update.check())));
  app.post(base + '/download', asyncHandler(async (_req, res) => res.status(202).json(update.start())));
  app.post(base + '/cancel', asyncHandler(async (_req, res) => res.json(await update.cancel())));
  app.get(base + '/installer', asyncHandler(async (_req, res) => res.type('text/plain').send(await update.installerHash())));
  const tool = '/api/desktop/tools/:name/download';
  app.get(tool, (req, res) => res.json(toolState(req.params.name)));
  app.post(tool, (req, res) => res.status(202).json(startTool(req.params.name)));
  app.get('/api/desktop/busy', (_req, res) => {
    const { runs, compiles } = maintenanceStatus(getDb());
    res.json({ busy: Boolean(runs.length || compiles.length || managingTex() || managingPython() || toolsBusy() || update.busy()) });
  });
}
