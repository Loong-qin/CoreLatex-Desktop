import fs from 'node:fs';
import { DESKTOP, projectDir } from '../config.js';
import { getDb } from '../db.js';
import { touchProject } from '../access.js';
import { flushProjectRooms } from '../collab.js';
import { assertStorageQuota } from '../quotas.js';
import { HttpError } from '../util.js';
import { createChangeset } from './agent/changesets.js';
import { fileHash } from './agent/fileState.js';
import { MAX_BYTES, readSource } from './externalFiles.js';
import { withWorkAdmission } from './maintenance.js';

function taskDb(project, grantId, taskId) {
  if (!DESKTOP) throw new HttpError(404, '仅桌面版支持本地 MCP 提案');
  if (!Number.isSafeInteger(project?.id) || project.id < 1 ||
      ![grantId, taskId].every(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))
    throw new HttpError(400, '无效的项目或 MCP 任务标识');
  return getDb();
}

function taskStatus(db, { id, status }) {
  const files = db.prepare('SELECT file_path AS path, status FROM changeset_files WHERE changeset_id=? ORDER BY id').all(id);
  return { id, status, files };
}

// Only return decisions on the requesting task. In particular, the re-reviewed
// diff may now include subsequent author edits that the task never had access to.
export function mcpProposalStatus({ project, grantId, taskId }) {
  const db = taskDb(project, grantId, taskId);
  const row = db.prepare(`SELECT c.id,c.status FROM desktop_mcp_proposals m JOIN changesets c ON c.id=m.changeset_id
    WHERE c.project_id=? AND m.grant_id=? AND m.task_id=?`).get(project.id, grantId, taskId);
  return row ? taskStatus(db, row) : null;
}

const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const validText = text => typeof text === 'string' && text.isWellFormed() && !text.includes('\0');

function prepareFiles(input) {
  if (!Array.isArray(input) || !input.length || input.length > 20)
    throw new HttpError(400, '一次提案须包含 1 至 20 个文件');
  const paths = new Set();
  let original = 0, proposed = 0;
  const files = input.map(item => {
    const { path, before, after, encoding } = item || {};
    if (typeof path !== 'string' || !/\.(tex|bib)$/i.test(path) || /(^|\/)_workspace\//i.test(path) ||
        (encoding !== undefined && encoding !== 'utf8') || (before !== null && !validText(before)) || !validText(after))
      throw new HttpError(400, 'MCP 只能新增或修改项目内的 UTF-8 .tex 和 .bib 文件');
    const key = pathKey(path);
    if (paths.has(key)) throw new HttpError(400, '提案内文件路径重复');
    paths.add(key);
    const from = Buffer.byteLength(before ?? ''), to = Buffer.byteLength(after);
    original += from;
    proposed += to;
    if (Math.max(from, to) > MAX_BYTES || Math.max(original, proposed) > 2 * MAX_BYTES)
      throw new HttpError(413, '单文件上限为 1 MiB，整批原文和新稿各不超过 2 MiB');
    return { path, before, after };
  });
  for (const key of paths) {
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      if (paths.has(key.slice(0, i))) throw new HttpError(400, '同一提案内文件与目录路径冲突');
    }
  }
  return { files, growth: Math.max(0, proposed - original) };
}

// Called after the grant, task scope and successful compilation have been
// verified by the desktop host. The review and its provenance commit together.
export function submitMcpProposal({ project, user, grantId, taskId, files: input }) {
  const db = taskDb(project, grantId, taskId);
  const { files, growth } = prepareFiles(input);
  const digest = fileHash(JSON.stringify([...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  return withWorkAdmission(db, () => {
    const owner = db.prepare(`SELECT u.* FROM users u JOIN projects p ON p.owner_id=u.id
      WHERE p.id=? AND u.id=? AND p.archived=0 AND p.deleted=0 AND u.status='active'`).get(project.id, user?.id);
    if (!owner) throw new HttpError(403, '当前项目不可写');
    const existing = db.prepare(`SELECT c.id,c.project_id,c.status,m.request_hash FROM desktop_mcp_proposals m
      JOIN changesets c ON c.id=m.changeset_id WHERE m.grant_id=? AND m.task_id=?`).get(grantId, taskId);
    if (existing) {
      if (existing.project_id !== project.id || existing.request_hash !== digest)
        throw new HttpError(409, '此 MCP 任务已提交，不能替换原提案');
      return taskStatus(db, existing);
    }

    const root = projectDir(project.id);
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new HttpError(403, '无效的项目目录');
    flushProjectRooms(project.id, { strict: true });
    const pending = db.prepare(`SELECT f.file_path FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id
      WHERE c.project_id=? AND f.status='pending'`).all(project.id).map(row => pathKey(row.file_path));
    for (const file of files) {
      if (readSource(root, file.path) !== file.before)
        throw new HttpError(409, '原文已变化，请重新读取并编译后再提交：' + file.path);
      const key = pathKey(file.path);
      if (pending.some(p => p === key || p.startsWith(key + '/') || key.startsWith(p + '/')))
        throw new HttpError(409, '此文件还有未决修改，请先在「合并更改」中处理：' + file.path);
    }
    assertStorageQuota(owner, growth);
    const { id } = createChangeset({ projectId: project.id, chatId: null, files,
      diffLimits: { timeout: 150, maxEditLength: 4000 } });
    if (!id) throw new HttpError(422, '提案与正式文件相同，没有可审阅的修改');
    db.prepare('INSERT INTO desktop_mcp_proposals(changeset_id,grant_id,task_id,request_hash) VALUES(?,?,?,?)')
      .run(id, grantId, taskId, digest);
    touchProject(project.id);
    return taskStatus(db, { id, status: 'pending' });
  });
}
