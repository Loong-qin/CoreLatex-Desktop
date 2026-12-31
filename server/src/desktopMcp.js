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
import { desktopMcpWorkspace, publishMcpProfile, clearMcpProfile } from './services/desktopMcpWorkspace.js';
import { desktopMcpActivity } from './services/desktopMcpActivity.js';
import { mountMcpEditor } from './services/desktopMcpEditor.js';
import { desktopMcpProjects } from './services/desktopMcpProjects.js';

const plugin = fileURLToPath(new URL('../mcp/corelatex-mcp.mjs', import.meta.url));
const hex = () => randomBytes(32).toString('hex');
const isHex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const mac = (key, value) => createHmac('sha256', key).update(value).digest('hex');
const MAX_FRAME = 4 * 1024 * 1024;

// Each grant has an independent pipe. A pipe name identifies a grant, never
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
    if (Buffer.byteLength(line) > 8 * 1024 * 1024) {
      if (!connected || !Number.isSafeInteger(value.id)) return close();
      return socket.write(JSON.stringify({ id: value.id, error: { code: 'RESPONSE_TOO_LARGE',
        message: '返回内容太大，任务仍在。请缩小读取范围或减少预览页数。' } }) + '\n');
    }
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
      return send({ ready: true, scope: grant.scope, projectTools: true, workspaceReady: grant.workspaceReady() });
    }
    if (!Number.isSafeInteger(frame?.id) || typeof frame.tool !== 'string' ||
        !frame.args || typeof frame.args !== 'object' || Array.isArray(frame.args)) return close();
    busy = true;
    try {
      const reply = await session.call(frame.tool, frame.args, { contextPaging: frame.contextPaging === true });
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
  // Separate records and key domains keep existing project credentials usable
  // and prevent them from ever acquiring permission to follow the workspace.
  db.exec("CREATE TABLE IF NOT EXISTS desktop_mcp_grants (project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, mode TEXT NOT NULL CHECK(mode IN ('read','repair')), seed TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS desktop_mcp_follow (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, mode TEXT NOT NULL CHECK(mode IN ('read','repair')), seed TEXT NOT NULL)");
  for (const table of ['desktop_mcp_grants', 'desktop_mcp_follow']) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
    for (const flag of ['extended', 'manage_projects']) {
      if (!columns.includes(flag))
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${flag} INTEGER NOT NULL DEFAULT 0 CHECK(${flag} IN (0,1))`);
    }
  }
  const workspace = desktopMcpWorkspace();
  const editor = mountMcpEditor(app, workspace, McpError);
  const activity = desktopMcpActivity();
  const projects = desktopMcpProjects({ db, user, workspace, editor, activity });
  app.post('/api/desktop/mcp/workspace', express.json({ limit: '64kb' }), asyncHandler(async (req, res) => {
    await ready;
    workspace.update(req.body ?? {});
    res.json({ ok: true, manageProjects: [...grants.values()].some(grant => grant.manageProjects) });
  }));
  const grants = new Map(), revisions = new Map();
  const projectRevisions = id => revisions.get(id) ?? { revision: 0, workspaceRevision: 0, memoryRevision: 0 };
  const follow = Symbol('follow');
  const fixedRow = db.prepare('SELECT mode,seed,extended,manage_projects FROM desktop_mcp_grants WHERE project_id=?');
  const followRow = db.prepare('SELECT mode,seed,extended,manage_projects FROM desktop_mcp_follow WHERE user_id=?');
  const stored = id => id === follow ? followRow.get(user.id) : fixedRow.get(id);
  let closed = false;
  function stop(id) {
    const grant = grants.get(id);
    if (!grant) return;
    grants.delete(id);
    grant.server.close();
    for (const disconnect of grant.clients) disconnect();
    activity.revoke(grant);
    if (id === follow) clearMcpProfile(grant.token);
  }
  const activate = async (project, { mode, seed, extended, manageProjects }, persist = false) => {
    const id = project?.id ?? follow;
    const key = project ? ['desktop-mcp-v1', project.public_id, mode, seed] : ['desktop-mcp-follow-v1', user.id, mode, seed];
    // Preserve existing basic credentials byte for byte. Even the same seed
    // must produce a different credential for an extended grant.
    if (extended) key.push('extended');
    if (manageProjects) key.push('manage-projects');
    const token = mac(getJwtSecret(), JSON.stringify(key));
    const grantId = createHash('sha256').update(token).digest('hex').slice(0, 32);
    const grant = {
      grantId, mode, user, token, scope: project ? 'project' : 'follow', extended, manageProjects,
      clients: new Set(), locks: new Map(), online: 0,
      workspaceReady: () => workspace.snapshot().ready,
      notify(target, key = 'revision') {
        const counters = projectRevisions(target.id);
        counters[key]++;
        revisions.set(target.id, counters);
      },
      currentFile(target) { return workspace.currentFile(this.current(target).public_id); },
      readEditor(target, options, signal) {
        return editor.request(this.current(target), options, signal);
      },
      assertActive() {
        assertWorkAdmission(db);
        const active = stored(id);
        const account = db.prepare('SELECT status FROM users WHERE id=?').get(user.id);
        if (closed || grants.get(id) !== grant || active?.seed !== seed || active.mode !== mode ||
            active.extended !== Number(extended) || active.manage_projects !== Number(manageProjects) || account?.status !== 'active')
          throw new HttpError(403, '连接已撤销，请在桌面版中重新连接。');
      },
      current(target, { includeInactive = false } = {}) {
        this.assertActive();
        const live = requireProjectAccess(user, target.public_id, { write: !(manageProjects && includeInactive) }).project;
        if ((target.id != null && live.id !== target.id) || (project && live.id !== project.id) || live.owner_id !== user.id)
          throw new HttpError(403, '不可访问此项目。');
        checkedDirectory(projectDir(live.id));
        return live;
      },
    };
    projects.bind(grant, project);
    activity.bind(grant);
    const server = grant.server = net.createServer(socket => accept(socket, grant, token));
    server.maxConnections = 8;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen('\\\\.\\pipe\\CoreLatex-MCP-' + grantId, () => {
        server.removeListener('error', reject);
        server.on('error', () => { if (grants.get(id) === grant) stop(id); });
        resolve();
      });
    });
    server.unref();
    try {
      if (closed) throw new HttpError(503, '桌面版正在退出。');
      if (id === follow) {
        db.transaction(() => {
          if (persist) db.prepare('INSERT OR REPLACE INTO desktop_mcp_follow(user_id,mode,seed,extended,manage_projects) VALUES(?,?,?,?,?)')
            .run(user.id, mode, seed, Number(extended), Number(manageProjects));
          publishMcpProfile(token);
        })();
      } else if (persist) {
        requireProjectAccess(user, project.public_id, { write: true });
        db.prepare('INSERT OR REPLACE INTO desktop_mcp_grants(project_id,mode,seed,extended,manage_projects) VALUES(?,?,?,?,?)')
          .run(project.id, mode, seed, Number(extended), Number(manageProjects));
      }
      stop(id);
      grants.set(id, grant);
    } catch (err) { server.close(); throw err; }
    return { mcpServers: { corelatex: { command: process.execPath, args: [plugin], env: { CORELATEX_MCP_TOKEN: token } } } };
  };
  const available = process.platform === 'win32' && fs.existsSync(plugin);
  const restore = async () => {
    if (!available) return;
    const rows = db.prepare('SELECT p.id,p.public_id,g.mode,g.seed,g.extended,g.manage_projects FROM desktop_mcp_grants g JOIN projects p ON p.id=g.project_id WHERE p.owner_id=?').all(user.id);
    const global = stored(follow);
    if (global) rows.push(global);
    await Promise.all(rows.map(p => activate(p.id == null ? null : p, {
      mode: p.mode, seed: p.seed, extended: p.extended === 1, manageProjects: p.manage_projects === 1 })
      .catch(() => console.error('[MCP] 无法恢复授权，请重新生成配置。'))));
  };
  const ready = restore();
  const status = id => {
    const state = key => {
      const row = stored(key);
      return { enabled: !!row, mode: row?.mode ?? null, active: !!grants.get(key)?.online,
        ...(row?.extended === 1 && { extended: true }), ...(row?.manage_projects === 1 && { manageProjects: true }) };
    };
    const activities = activity.list(id), recentTasks = activity.recent(id);
    return { ...state(id), ...projectRevisions(id), ...(activities.length && { activities }),
      ...(recentTasks.length && { recentTasks }),
      follow: { ...state(follow), lockedProjects: [...new Set(grants.get(follow)?.locks.values())] } };
  };
  const route = '/api/projects/:projectId/desktop-mcp';
  for (const action of ['answer', 'cancel']) {
    app.post(route + '/' + action, express.json({ limit: '64kb' }), (req, res) => {
      const { project, access } = requireProjectAccess(user, req.params.projectId, { write: true });
      if (access !== 'owner') throw new HttpError(403, '仅项目所有者可操作 MCP 任务。');
      activity[action](project, req.body ?? {});
      res.json({ ok: true });
    });
  }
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
    const scope = req.query.scope ?? 'project';
    if (!['project', 'follow'].includes(scope)) throw new HttpError(400, '请选择有效的 MCP 授权范围。');
    const id = scope === 'follow' ? follow : project.id;
    if (updating.has(id)) throw new HttpError(409, '连接正在更新。');
    if (req.method === 'DELETE') {
      if (id === follow) db.prepare('DELETE FROM desktop_mcp_follow WHERE user_id=?').run(user.id);
      else db.prepare('DELETE FROM desktop_mcp_grants WHERE project_id=?').run(project.id);
      stop(id);
      return res.json(status(project.id));
    }
    if (req.method !== 'POST') return res.sendStatus(405);
    assertWorkAdmission(db);
    if (!available) throw new HttpError(503, '请使用包含 MCP 插件的 Windows 桌面版。');
    const { mode, extended = false, manageProjects = false } = req.body ?? {};
    if (!['read', 'repair'].includes(mode)) throw new HttpError(400, '请选择只读或修复模式。');
    if (typeof extended !== 'boolean') throw new HttpError(400, '请明确选择是否启用完整工具。');
    if (typeof manageProjects !== 'boolean') throw new HttpError(400, '请明确选择是否允许项目管理。');
    requireProjectAccess(user, project.public_id, { write: true });
    updating.add(id);
    try {
      const config = await activate(id === follow ? null : project, { mode, seed: hex(), extended, manageProjects }, true);
      res.set('Cache-Control', 'no-store').json({ ...status(project.id), config });
    } finally { updating.delete(id); }
  }));
  return () => {
    if (closed) return;
    closed = true;
    editor.shutdown();
    for (const id of grants.keys()) stop(id);
  };
}
