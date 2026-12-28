import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { getDb } from './db.js';
import { getJwtSecret, projectDir } from './config.js';
import { checkedDirectory } from './services/desktopTexCatalog.js';
import { requireProjectAccess } from './access.js';
import { HttpError, asyncHandler } from './util.js';
import { assertWorkAdmission } from './services/maintenance.js';
import { createMcpTaskSession, McpError, mcpPreview, pruneMcpPreviews } from './services/desktopMcpTasks.js';

const plugin = fileURLToPath(new URL('../mcp/corelatex-mcp.mjs', import.meta.url));
const hex = () => randomBytes(32).toString('hex');
const isHex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const mac = (key, value) => createHmac('sha256', key).update(value).digest('hex');
const MAX_FRAME = 4 * 1024 * 1024;

// Each project has an independent pipe. A pipe name identifies a grant, never
// authorizes it. Prove both endpoints without sending the bearer in either direction.
function accept(socket, grant, token) {
  const abort = new AbortController();
  const close = () => { abort.abort(); socket.destroy(); };
  grant.clients.add(close);
  let connected = false, expected, session;
  socket.on('error', close);
  socket.on('end', close);
  socket.on('close', () => {
    abort.abort();
    grant.clients.delete(close);
    if (connected) grant.online--;
    session?.dispose();
  });
  socket.setTimeout(10000, close);
  const send = value => {
    const line = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(line) > 8 * 1024 * 1024) return close();
    socket.write(line);
  };
  let chunks = [], size = 0, busy = false;
  socket.on('data', async chunk => {
    if (busy || (size += chunk.length) > (connected ? MAX_FRAME : 1024)) return close();
    chunks.push(chunk);
    const end = chunk.indexOf(10);
    if (end < 0) return;
    if (end !== chunk.length - 1) return close();
    let frame;
    try { frame = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
    catch { return close(); }
    chunks = []; size = 0;
    if (!connected) {
      if (!expected) {
        if (frame?.hello !== 1 || !isHex(frame.nonce)) return close();
        const nonce = hex(), challenge = frame.nonce + ':' + nonce;
        expected = mac(token, 'client:' + challenge);
        return send({ nonce, proof: mac(token, 'server:' + challenge) });
      }
      if (!isHex(frame?.proof) || !timingSafeEqual(Buffer.from(frame.proof), Buffer.from(expected))) return close();
      socket.setTimeout(0);
      connected = true;
      grant.online++;
      session = createMcpTaskSession(grant, abort.signal);
      return send({ ready: true });
    }
    if (!Number.isSafeInteger(frame?.id) || typeof frame.tool !== 'string' ||
        !frame.args || typeof frame.args !== 'object' || Array.isArray(frame.args)) return close();
    busy = true;
    try {
      const reply = await session.call(frame.tool, frame.args);
      if (!abort.signal.aborted) send({ id: frame.id, ...reply });
    } catch (e) {
      if (abort.signal.aborted) return;
      const error = e instanceof McpError || e instanceof HttpError
        ? { code: e instanceof McpError ? e.code : 'DESKTOP_' + e.status, message: e.message }
        : { code: 'TOOL_FAILED', message: '操作未完成，请检查项目状态和运行环境。' };
      send({ id: frame.id, error });
    } finally { busy = false; }
  });
}

export function mountDesktopMcp(app, user) {
  const db = getDb();
  // The database stores a random, revocable seed only. Bind it to the data
  // directory's secret and project so that a copied row cannot grant access.
  db.exec("CREATE TABLE IF NOT EXISTS desktop_mcp_grants (project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, mode TEXT NOT NULL CHECK(mode IN ('read','repair')), seed TEXT NOT NULL)");
  const grants = new Map();
  let closed = false;
  function stop(id) {
    const grant = grants.get(id);
    if (!grant) return;
    grants.delete(id);
    grant.server.close();
    for (const disconnect of grant.clients) disconnect();
  }
  const activate = async (project, mode, seed, persist) => {
    const token = mac(getJwtSecret(), JSON.stringify(['desktop-mcp-v1', project.public_id, mode, seed]));
    const grantId = createHash('sha256').update(token).digest('hex').slice(0, 32);
    const grant = {
      grantId, mode, user, clients: new Set(), online: 0, revision: 0,
      current() {
        assertWorkAdmission(db);
        const active = db.prepare('SELECT seed FROM desktop_mcp_grants WHERE project_id=?').get(project.id);
        const account = db.prepare('SELECT status FROM users WHERE id=?').get(user.id);
        if (closed || grants.get(project.id) !== grant || active?.seed !== seed || account?.status !== 'active')
          throw new HttpError(403, '连接已撤销，请在桌面版中重新连接。');
        const live = requireProjectAccess(user, project.public_id, { write: true }).project;
        if (live.id !== project.id || live.owner_id !== user.id) throw new HttpError(403, '不可访问此项目。');
        checkedDirectory(projectDir(live.id));
        return live;
      },
    };
    const server = grant.server = net.createServer(socket => accept(socket, grant, token));
    server.maxConnections = 8;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen('\\\\.\\pipe\\CoreLatex-MCP-' + grantId, () => {
        server.removeListener('error', reject);
        server.on('error', () => { if (grants.get(project.id) === grant) stop(project.id); });
        resolve();
      });
    });
    server.unref();
    try {
      if (closed) throw new HttpError(503, '桌面版正在退出。');
      if (persist) {
        requireProjectAccess(user, project.public_id, { write: true });
        db.prepare('INSERT OR REPLACE INTO desktop_mcp_grants(project_id,mode,seed) VALUES(?,?,?)').run(project.id, mode, seed);
      }
      stop(project.id);
      grants.set(project.id, grant);
    } catch (err) { server.close(); throw err; }
    return { mcpServers: { corelatex: { command: process.execPath, args: [plugin], env: { CORELATEX_MCP_TOKEN: token } } } };
  };
  const available = process.platform === 'win32' && fs.existsSync(plugin);
  const ready = available ? Promise.all(db.prepare('SELECT p.id,p.public_id,g.mode,g.seed FROM desktop_mcp_grants g JOIN projects p ON p.id=g.project_id WHERE p.owner_id=?').all(user.id)
    .map(p => activate(p, p.mode, p.seed, false).catch(() => console.error('[MCP] 无法恢复项目连接，请重新生成配置。')))) : Promise.resolve();
  const status = id => {
    const grant = grants.get(id);
    const stored = db.prepare('SELECT mode FROM desktop_mcp_grants WHERE project_id=?').get(id);
    return { enabled: !!stored, mode: stored?.mode ?? null, revision: grant?.revision ?? 0, active: !!grant?.online };
  };
  const route = '/api/projects/:projectId/desktop-mcp';
  pruneMcpPreviews();
  app.get(route + '/proposals/:id/pdf', (req, res) => {
    const { project, access } = requireProjectAccess(user, req.params.projectId);
    if (access !== 'owner' || !/^[1-9]\d*$/.test(req.params.id)) throw new HttpError(404, '提案不存在。');
    res.type('application/pdf').sendFile(mcpPreview(project.id, req.params.id));
  });
  const updating = new Set();
  app.all(route, express.json({ limit: '2kb' }), asyncHandler(async (req, res) => {
    await ready;
    const { project, access } = requireProjectAccess(user, req.params.projectId);
    if (access !== 'owner') throw new HttpError(403, '仅项目所有者可管理 MCP。');
    if (req.method === 'GET') return res.json(status(project.id));
    if (updating.has(project.id)) throw new HttpError(409, '项目连接正在更新。');
    if (req.method === 'DELETE') {
      db.prepare('DELETE FROM desktop_mcp_grants WHERE project_id=?').run(project.id);
      stop(project.id);
      return res.json(status(project.id));
    }
    if (req.method !== 'POST') return res.sendStatus(405);
    assertWorkAdmission(db);
    if (!available) throw new HttpError(503, '请使用包含 MCP 插件的 Windows 桌面版。');
    const mode = req.body?.mode;
    if (!['read', 'repair'].includes(mode)) throw new HttpError(400, '请选择只读或修复模式。');
    requireProjectAccess(user, project.public_id, { write: true });
    updating.add(project.id);
    try {
      const config = await activate(project, mode, hex(), true);
      res.set('Cache-Control', 'no-store').json({ ...status(project.id), config });
    } finally { updating.delete(project.id); }
  }));
  return () => { closed = true; for (const id of grants.keys()) stop(id); };
}
