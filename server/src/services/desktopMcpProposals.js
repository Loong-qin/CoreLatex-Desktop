import { DESKTOP, projectDir } from '../config.js';
import { getDb } from '../db.js';
import { touchProject } from '../access.js';
import { flushProjectRooms } from '../collab.js';
import { assertStorageQuota } from '../quotas.js';
import { HttpError } from '../util.js';
import { createChangeset } from './agent/changesets.js';
import { MAX_DELETION_BYTES, projectAssetTarget, readDeletionTarget } from './agent/deletePolicy.js';
import { fileReviewKind } from './agent/fileReview.js';
import { fileHash } from './agent/fileState.js';
import { MAX_BYTES, readSource, sourceTarget } from './externalFiles.js';
import { withWorkAdmission } from './maintenance.js';

function projectDb(project) {
  if (!DESKTOP) throw new HttpError(404, '仅桌面版支持本地 MCP 提案');
  if (!Number.isSafeInteger(project?.id) || project.id < 1) throw new HttpError(400, '无效的项目标识');
  return getDb();
}

function taskDb(project, grantId, taskId) {
  const db = projectDb(project);
  if (![grantId, taskId].every(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))
    throw new HttpError(400, '无效的 MCP 任务标识');
  return db;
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

function snapshotBytes(value, encoding) {
  if (value === null) return 0;
  if (typeof value !== 'string') throw new HttpError(400, '请提供完整的原文件和提案内容');
  if (encoding === 'base64') {
    if (value.length > 4 * Math.ceil(MAX_DELETION_BYTES / 3)) throw new HttpError(413, '单个附件不能超过 20 MiB');
    // Buffer.from alone silently accepts truncated or malformed Base64.
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new HttpError(400, '无效的二进制文件内容');
    return bytes.length;
  }
  if (!value.isWellFormed() || value.includes('\0')) throw new HttpError(400, '仅支持有效的 UTF-8 文本');
  return Buffer.byteLength(value);
}

function prepareFiles(input, extended) {
  if (!Array.isArray(input) || input.length > 20)
    throw new HttpError(400, '一次提案须包含 1 至 20 个文件');
  const paths = new Set();
  let original = 0, proposed = 0, originalAssets = 0, proposedAssets = 0;
  const files = input.map(item => {
    const { path, before, after, encoding = 'utf8' } = item || {};
    if (typeof path !== 'string' || !['utf8', 'base64'].includes(encoding) || (before === null && after === null))
      throw new HttpError(400, '无效的提案文件');
    if (extended !== true && (!/\.(tex|bib)$/i.test(path) || encoding !== 'utf8' || after === null))
      throw new HttpError(400, 'MCP 只能新增或修改项目内的 UTF-8 .tex 和 .bib 文件');
    const key = pathKey(path);
    if (paths.has(key)) throw new HttpError(400, '提案内文件路径重复');
    paths.add(key);
    const from = snapshotBytes(before, encoding), to = snapshotBytes(after, encoding);
    const file = { path, before, after, ...(encoding === 'base64' && { encoding }) };
    if (fileReviewKind(file)) {
      originalAssets += from;
      proposedAssets += to;
      if (Math.max(from, to) > MAX_DELETION_BYTES || Math.max(originalAssets, proposedAssets) > 2 * MAX_DELETION_BYTES)
        throw new HttpError(413, '附件或删除文件单个不超过 20 MiB，整批原件和新件各不超过 40 MiB');
    } else {
      original += from;
      proposed += to;
      if (Math.max(from, to) > MAX_BYTES || Math.max(original, proposed) > 2 * MAX_BYTES)
        throw new HttpError(413, '文本文件单个不超过 1 MiB，整批原文和新稿各不超过 2 MiB');
    }
    return file;
  });
  for (const key of paths) {
    for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1)) {
      if (paths.has(key.slice(0, i))) throw new HttpError(400, '同一提案内文件与目录路径冲突');
    }
  }
  return { files, growth: Math.max(0, proposed + proposedAssets - original - originalAssets) };
}

function projectOwner(db, project) {
  const owner = db.prepare(`SELECT u.*,p.main_file FROM users u JOIN projects p ON p.owner_id=u.id
    WHERE p.id=? AND p.archived=0 AND p.deleted=0 AND u.status='active'`).get(project.id);
  if (!owner) throw new HttpError(403, '当前项目不可写');
  return owner;
}

function checkFiles(db, project, owner, { files, growth }) {
  if (!files.length) return;
  const root = projectDir(project.id);
  const live = { main_file: owner.main_file };
  flushProjectRooms(project.id, { strict: true });
  const pending = db.prepare(`SELECT f.file_path FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id
    WHERE c.project_id=? AND f.status='pending'`).all(project.id).map(row => pathKey(row.file_path));
  for (const file of files) {
    const kind = fileReviewKind(file);
    if (kind) {
      const { stat } = sourceTarget(root, file.path);
      if (kind !== 'delete') projectAssetTarget(live, file.path, root);
      // Deletions and replacements must match exact bytes. The native
      // deletion reader checks identity before, during and after the read.
      if (!!stat !== (file.before !== null) ||
          (stat && !readDeletionTarget(live, file.path, root).equals(Buffer.from(file.before, file.encoding))))
        throw baselineConflict(file);
    } else if (readSource(root, file.path) !== file.before) throw baselineConflict(file);
    const key = pathKey(file.path);
    if (pending.some(p => p === key || p.startsWith(key + '/') || key.startsWith(p + '/')))
      throw new HttpError(409, '此文件还有未决修改，请先在「合并更改」中处理：' + file.path);
  }
  if (growth) assertStorageQuota(owner, growth);
}

function baselineConflict(file) {
  return new HttpError(409, '原文件已变化，请重新核对并编译后再提交：' + file.path);
}

// Use the same path, size, quota and baseline checks for the task's working
// buffer as for its final submission. Only a working buffer may be empty.
export function verifyMcpFiles(project, input, { extended = false } = {}) {
  const db = projectDb(project);
  checkFiles(db, project, projectOwner(db, project), prepareFiles(input, extended));
}

// Called after the grant, task scope and successful compilation have been
// verified by the desktop host. The review and its provenance commit together.
export function submitMcpProposal({ project, user, grantId, taskId, files: input, extended = false }) {
  const db = taskDb(project, grantId, taskId);
  const prepared = prepareFiles(input, extended);
  const { files } = prepared;
  if (!files.length) throw new HttpError(400, '一次提案至少需要一个文件');
  // Leave existing text-only task IDs compatible. Bound serialization of
  // larger binary/deletion snapshots without changing their byte identity.
  const identity = files.map(file => fileReviewKind(file)
    ? { ...file, before: fileHash(file.before), after: fileHash(file.after) } : file);
  const digest = fileHash(JSON.stringify(identity.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  return withWorkAdmission(db, () => {
    const owner = projectOwner(db, project);
    if (owner.id !== user?.id) throw new HttpError(403, '当前项目不可写');
    const existing = db.prepare(`SELECT c.id,c.project_id,c.status,m.request_hash FROM desktop_mcp_proposals m
      JOIN changesets c ON c.id=m.changeset_id WHERE m.grant_id=? AND m.task_id=?`).get(grantId, taskId);
    if (existing) {
      if (existing.project_id !== project.id || existing.request_hash !== digest)
        throw new HttpError(409, '此 MCP 任务已提交，不能替换原提案');
      return taskStatus(db, existing);
    }

    checkFiles(db, project, owner, prepared);
    const { id } = createChangeset({ projectId: project.id, chatId: null, files,
      diffLimits: { timeout: 150, maxEditLength: 4000 } });
    if (!id) throw new HttpError(422, '提案与正式文件相同，没有可审阅的修改');
    db.prepare('INSERT INTO desktop_mcp_proposals(changeset_id,grant_id,task_id,request_hash) VALUES(?,?,?,?)')
      .run(id, grantId, taskId, digest);
    touchProject(project.id);
    return taskStatus(db, { id, status: 'pending' });
  });
}
