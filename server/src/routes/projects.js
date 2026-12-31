import fs from 'node:fs';
import { deleteProjectArtifacts } from '../services/agent/artifacts.js';
import { purgeProjectPythonPackages } from '../services/desktopPythonPackages.js';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import * as unzipper from 'unzipper';
import { getDb } from '../db.js';
import { cancelProjectRuns } from '../services/agent/runs.js';
import { refreshProjectRoomPermissions, removeProjectRooms } from '../collab.js';
import { DESKTOP, projectDir } from '../config.js';
import { requireProjectAccess } from '../access.js';
import { assertCanCreateProject, assertStorageQuota } from '../quotas.js';
import { asyncHandler, HttpError, isReservedName, projectStorageBytes, projectStorageBytesAsync, sendCancellableJson } from '../util.js';

import { createProject, updateProjectSettings, changeProjectState, writeStarter } from '../services/projectManagement.js';
import { archiveFilesystemPath, archiveParent, decodeZipEntries, readExportEntries, validateZipTree, writeProjectZip } from '../services/projectArchive.js';
import { utf8Name } from '../services/rawPaths.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 * 1024 },
});

function rowToProject(db, r, userId, { includeSize = true } = {}) {
  const owner = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(r.owner_id);
  let role = 'owner';
  if (r.owner_id !== userId) {
    const m = db
      .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
      .get(r.id, userId);
    role = m ? m.role : null;
  }
  return {
    id: r.id,
    publicId: r.public_id || String(r.id),
    name: r.name,
    ownerId: r.owner_id,
    ownerName: owner ? owner.display_name || owner.username : '?',
    role,
    archived: !!r.archived,
    deleted: !!r.deleted,
    mainFile: r.main_file,
    compileEngine: r.compile_engine,
    texVersion: r.tex_version || 'system',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(includeSize ? { sizeBytes: projectStorageBytes(projectDir(r.id)) } : {}),
  };
}

router.get('/', asyncHandler(async (req, res) => {
  const db = getDb();
  const view = String(req.query.view || 'all');
  const q = String(req.query.q || '').toLowerCase();
  // Project switchers only need metadata; avoid walking every project directory.
  const includeSize = req.query.summary !== '1';
  let rows;
  if (view === 'trash') {
    rows = db.prepare('SELECT * FROM projects WHERE owner_id = ? AND deleted = 1 ORDER BY updated_at DESC').all(req.user.id);
  } else if (view === 'archived') {
    rows = db.prepare(`
      SELECT DISTINCT p.* FROM projects p
      LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?
      WHERE (p.owner_id = ? OR m.user_id IS NOT NULL) AND p.deleted = 0 AND p.archived = 1
      ORDER BY p.updated_at DESC`).all(req.user.id, req.user.id);
  } else {
    rows = db.prepare(`
      SELECT DISTINCT p.* FROM projects p
      LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?
      WHERE (p.owner_id = ? OR m.user_id IS NOT NULL) AND p.deleted = 0 AND p.archived = 0
      ORDER BY p.updated_at DESC`).all(req.user.id, req.user.id);
    if (view === 'mine') rows = rows.filter((r) => r.owner_id === req.user.id);
    if (view === 'shared') rows = rows.filter((r) => r.owner_id !== req.user.id);
  }
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q));
  const list = rows.map((r) => rowToProject(db, r, req.user.id, { includeSize: false })).filter((p) => p.role);
  if (!includeSize) { res.json({ projects: list }); return; }
  await sendCancellableJson(res, async signal => {
    for (const project of list) {
      signal.throwIfAborted();
      project.sizeBytes = await projectStorageBytesAsync(projectDir(project.id), { signal });
    }
    return { projects: list };
  });
}));

router.post('/', asyncHandler(async (req, res) => {
  const project = createProject(req.user, req.body?.name);
  res.status(201).json({ project: rowToProject(getDb(), project, req.user.id) });
}));

router.post('/import', upload.single('file'), asyncHandler(async (req, res) => {
  assertCanCreateProject(req.user);
  if (!req.file) throw new HttpError(400, '请上传 zip 文件');
  const db = getDb();
  let name = String(req.body?.name || '').trim()
    || path.basename(req.file.originalname || 'imported.zip').replace(/\.zip$/i, '').slice(0, 120);
  if (!name) name = 'imported';
  const zip = await unzipper.Open.buffer(req.file.buffer);
  const entries = decodeZipEntries(zip);
  const topLevels = new Set(entries.map(({ name }) => name.split('/')[0]));
  const stripTop = topLevels.size === 1 && entries.some(({ name }) => name.includes('/')) &&
    entries.every(item => !item.mapped && utf8Name(Buffer.from(item.name, 'latin1')) !== null &&
      (item.entry.type === 'Directory' || item.name.includes('/')));
  const safeEntries = entries.flatMap(item => {
    const relative = stripTop ? item.name.split('/').slice(1).join('/') : item.name;
    if (!relative || isReservedName(relative.split('/')[0])) return [];
    return [{ ...item, name: relative }];
  });
  validateZipTree(safeEntries);
  const total = safeEntries.reduce((sum, { entry }) => sum + (entry.uncompressedSize || 0), 0);
  assertStorageQuota(req.user, total);
  const { id } = createProject(req.user, name, { importing: true });
  const dir = projectDir(id);
  try {
    for (const { entry, name } of safeEntries) {
      const dest = archiveFilesystemPath(dir, name);
      if (entry.type === 'Directory') fs.mkdirSync(dest, { recursive: true });
      else {
        fs.mkdirSync(archiveFilesystemPath(dir, archiveParent(name)), { recursive: true });
        fs.writeFileSync(dest, await entry.buffer(), { flag: 'wx' });
      }
    }
    // 保证存在入口文件
    if (!fs.existsSync(path.join(dir, 'main.tex'))) {
      const tex = safeEntries.filter(({ entry, name }) => entry.type === 'File' && /\.tex$/i.test(name))
        .map(({ name }) => utf8Name(Buffer.from(name, 'latin1'))).find(name => name !== null);
      if (tex) db.prepare('UPDATE projects SET main_file = ? WHERE id = ?').run(tex, id);
      else writeStarter(dir, id, name);
    }
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    throw err;
  }
  res.status(201).json({ project: rowToProject(db, db.prepare('SELECT * FROM projects WHERE id = ?').get(id), req.user.id) });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const { project, access } = requireProjectAccess(req.user, req.params.id);
  const details = rowToProject(getDb(), project, req.user.id, { includeSize: false });
  if (req.query.summary === '1') { res.json({ project: details, myRole: access }); return; }
  await sendCancellableJson(res, async signal => {
    details.sizeBytes = await projectStorageBytesAsync(projectDir(project.id), { signal });
    return { project: details, myRole: access };
  });
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  updateProjectSettings(req.user, req.params.id, req.body || {});
  res.json({ ok: true });
}));

for (const action of ['archive', 'unarchive', 'delete', 'restore']) {
  router.post('/:id/' + action, asyncHandler(async (req, res) => {
    await changeProjectState(req.user, req.params.id, action);
    res.json({ ok: true });
  }));
}

router.post('/:id/purge', asyncHandler(async (req, res) => {
  const db = getDb();
  const { project, access } = requireProjectAccess(req.user, req.params.id);
  if (access !== 'owner') throw new HttpError(403, '仅拥有者可彻底删除项目');
  if (!project.deleted) throw new HttpError(400, '项目不在回收站');
  await cancelProjectRuns(project.id);
  if (!db.prepare('SELECT deleted FROM projects WHERE id = ?').get(project.id)?.deleted) {
    throw new HttpError(409, '项目已恢复或已被删除，请刷新列表');
  }
  if (DESKTOP) purgeProjectPythonPackages(project.id);
  removeProjectRooms(project.id);
  deleteProjectArtifacts(project.id, db);
  fs.rmSync(projectDir(project.id), { recursive: true, force: true });
  db.transaction(() => {
    db.prepare('DELETE FROM agent_runs WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM agent_drafts WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM chats WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM changesets WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM review_bases WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM project_memories WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM versions WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM reviews WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM compile_jobs WHERE project_id = ?').run(project.id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);
  })();
  res.json({ ok: true });
}));

router.get('/:id/export', asyncHandler(async (req, res) => {
  const { project } = requireProjectAccess(req.user, req.params.id);
  const entries = await readExportEntries(projectDir(project.id), { includeWorkspace: req.query.includeWorkspace === '1' });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(project.name)}.zip"`);
  await writeProjectZip(entries, res);
}));

router.get('/:id/members', asyncHandler(async (req, res) => {
  const { project } = requireProjectAccess(req.user, req.params.id);
  const db = getDb();
  const members = db.prepare(`
    SELECT m.user_id AS userId, m.role, u.username, u.display_name AS displayName
    FROM project_members m JOIN users u ON u.id = m.user_id
    WHERE m.project_id = ?`).all(project.id);
  const owner = db.prepare('SELECT id, username, display_name FROM users WHERE id = ?').get(project.owner_id);
  res.json({
    owner: { userId: owner.id, username: owner.username, displayName: owner.display_name },
    members,
  });
}));

router.post('/:id/members', asyncHandler(async (req, res) => {
  const { project, access } = requireProjectAccess(req.user, req.params.id, { write: true });
  if (access !== 'owner') throw new HttpError(403, '仅拥有者可管理共享');
  const username = String(req.body?.username || '').trim();
  const role = req.body?.role === 'viewer' ? 'viewer' : 'editor';
  const db = getDb();
  const target = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!target) throw new HttpError(404, '用户不存在');
  if (target.id === project.owner_id) throw new HttpError(400, '不能共享给拥有者');
  db.prepare('INSERT OR REPLACE INTO project_members (project_id, user_id, role) VALUES (?,?,?)')
    .run(project.id, target.id, role);
  refreshProjectRoomPermissions(project.id);
  if (role === 'viewer') await cancelProjectRuns(project.id, { userId: target.id });
  res.json({ ok: true });
}));

router.delete('/:id/members/:userId', asyncHandler(async (req, res) => {
  const { project, access } = requireProjectAccess(req.user, req.params.id, { write: true });
  if (access !== 'owner') throw new HttpError(403, '仅拥有者可管理共享');
  getDb().prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?')
    .run(project.id, Number(req.params.userId));
  refreshProjectRoomPermissions(project.id);
  await cancelProjectRuns(project.id, { userId: Number(req.params.userId) });
  res.json({ ok: true });
}));

export default router;
