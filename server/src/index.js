import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { PORT, HOST, ensureDataDirs, DATA_DIR, DESKTOP } from './config.js';
import { desktopSession, mountDesktop } from './desktop.js';
import { mountDesktopMcp } from './desktopMcp.js';
import { getDb } from './db.js';
import { initializeMaintenanceProcess, beginShutdown, maintenanceStatus } from './services/maintenance.js';
import { requireAuth } from './auth.js';
import { HttpError } from './util.js';
import authRoutes from './routes/auth.js';
import agentTokenRoutes from './routes/agentTokens.js';
import externalRoutes from './routes/external.js';
import userRoutes from './routes/users.js';
import projectRoutes from './routes/projects.js';
import fileRoutes from './routes/files.js';
import compileRoutes from './routes/compile.js';
import versionsRoutes from './routes/versions.js';
import reviewRoutes from './routes/reviews.js';
import adminRoutes from './routes/admin.js';
import stylePresetRoutes from './routes/stylePresets.js';
import runtimeResourceRoutes from './routes/runtimeResources.js';
import { activeRuntimeJobCount } from './services/runtimeResources.js';
import texRuntimeRoutes from './routes/texRuntimes.js';
import aiRoutes, { settingsRouter as aiSettingsRoutes } from './routes/ai.js';
import { setupCollab, closeCollabForShutdown } from './collab.js';
import { migratePendingReviews } from './services/agent/changesets.js';
import { publishInterruptedDrafts } from './services/agent/draftPersistence.js';
import { installFetchShim } from './fetchShim.js';
import { cleanupOrphanArtifacts } from './services/agent/artifacts.js';

// fetch 端口兜底:必须最先安装,模型网关可能落在 Node fetch 的受限端口段(如 6667)
installFetchShim();

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let shutdownRequested = false;

export function createApp(session) {
  const app = express();
  if (DESKTOP) {
    mountDesktop(app, session);
    app.locals.closeMcp = mountDesktopMcp(app, session.user);
  }
  app.get('/api/health', (_req, res) => res.json({ ok: true, name: 'CoreLatex', maintenanceProtocol: 1, shuttingDown: shutdownRequested }));
  app.use((_req, res, next) => shutdownRequested
    ? res.status(503).json({ error: '服务正在安全重启，请稍后重试。' }) : next());
  if (!DESKTOP) app.use('/api/external/v1', externalRoutes);
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));
  if (!DESKTOP) {
    app.use('/api/auth', authRoutes);
    app.use('/api', requireAuth);
    app.use('/api/projects/:id/agent-tokens', agentTokenRoutes);
    app.use('/api/projects', reviewRoutes);
    app.use('/api/admin', adminRoutes);
  } else {
    const unavailable = (_req, res) => res.status(404).json({ error: '桌面版不提供此接口' });
    app.use(['/api/admin', '/api/users/me/password', '/api/users/me/profile',
      '/api/projects/:id/members', '/api/settings/mcp', '/collab'], unavailable);
  }
  app.use('/api/users', userRoutes);
  app.use('/api/projects', projectRoutes, fileRoutes, compileRoutes, versionsRoutes, aiRoutes);
  app.use('/api/settings', aiSettingsRoutes);
  app.use('/api/style-presets', stylePresetRoutes);
  app.use('/api', runtimeResourceRoutes, texRuntimeRoutes);

  // 生产模式：托管前端构建产物
  const dist = path.resolve(__dirname, '..', '..', 'web', 'dist');
  if (fs.existsSync(dist)) {
    app.use(express.static(dist));
    app.get(/^(?!\/api|\/collab).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  // 统一错误处理
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: '请求体不是有效的 JSON' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: '请求体过大' });
    if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '文件超出大小限制' });
    console.error('[server error]', err);
    res.status(500).json({ error: '服务器内部错误' });
  });

  return app;
}

export function startServer(port = PORT, host = HOST, session) {
  if (DESKTOP && !session) throw new Error('请从桌面宿主启动');
  ensureDataDirs();
  initializeMaintenanceProcess(getDb());
  publishInterruptedDrafts(getDb());
  cleanupOrphanArtifacts();
  // 滚动审阅迁移：遗留未确认变更集重新应用 + 建立审阅基线（一次性、幂等）
  migratePendingReviews();
  const app = createApp(session);
  const server = http.createServer(app);
  if (DESKTOP) {
    server.closeMcp = app.locals.closeMcp;
    server.once('close', server.closeMcp);
  }
  if (!DESKTOP) setupCollab(server);
  server.listen(port, DESKTOP ? '127.0.0.1' : host);
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const session = DESKTOP ? desktopSession() : null;
  const server = startServer(PORT, HOST, session);
  if (DESKTOP) {
    server.once('error', error => {
      if (PORT && ['EADDRINUSE', 'EACCES'].includes(error.code)) server.listen(0, '127.0.0.1');
      else throw error;
    });
  }
  let retry, closing = false;
  const shutdown = () => {
    if (closing) return;
    clearTimeout(retry);
    if (!shutdownRequested) {
      // Detached SSE observers do not own run lifetime. Keep the API usable
      // while an admitted run awaits a user answer or compile cleanup finishes.
      // Once empty, checking and closing admission happen in one sync tick.
      try {
        const work = maintenanceStatus(getDb());
        if (work.runs.length || work.compiles.length || activeRuntimeJobCount()) {
          console.error(`[shutdown] 等待已启动任务结束：${work.runs.length} 个智能体任务，${work.compiles.length} 个编译租约，${activeRuntimeJobCount()} 个环境安装。`);
          retry = setTimeout(shutdown, 1000);
          return;
        }
      } catch (error) {
        console.error('[shutdown] 无法确认任务是否结束，拒绝退出:', error.message);
        retry = setTimeout(shutdown, 1000);
        return;
      }
      shutdownRequested = true;
      beginShutdown();
    }
    let sockets;
    try { sockets = closeCollabForShutdown(); }
    catch (error) {
      // Never turn a failed persistence attempt into a successful exit. The
      // release helper sends TERM without a forced-kill timeout and stops the
      // rollout if this process cannot save; accepted edits remain in memory.
      console.error('[shutdown] 协作修改尚未安全落盘，保留内存并重试:', error.message);
      retry = setTimeout(shutdown, 1000);
      return;
    }
    closing = true;
    // The WebView can stay alive until the host has joined this process.
    // End its editor event stream before HTTP waits for active responses.
    server.closeMcp?.();
    // Only already-flushed WebSockets may be terminated if a peer does not
    // acknowledge its close frame. Active HTTP responses finish normally.
    const closePeers = setTimeout(() => { for (const socket of sockets) socket.terminate(); }, 1000);
    closePeers.unref();
    server.close(error => {
      clearTimeout(closePeers);
      if (error) { console.error('[shutdown]', error.message); process.exitCode = 1; return; }
      // On Windows an update check may still be closing its network handles.
      // Let Node drain them before exiting. The desktop host bounds the wait.
      if (!DESKTOP) process.exit(0);
    });
    server.closeIdleConnections?.();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  if (DESKTOP) {
    process.stdin.once('end', shutdown);
    process.stdin.resume();
  }
  server.on('listening', () => {
    const addr = server.address();
    if (DESKTOP) {
      process.stdout.write('READY ' + addr.port + ' ' + session.key + '\n');
      return;
    }
    console.log(`CoreLatex server listening at http://${addr.address}:${addr.port}`);
    console.log(`数据目录: ${DATA_DIR}`);
  });
}
