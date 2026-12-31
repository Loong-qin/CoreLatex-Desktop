import { DESKTOP } from '../config.js';
import { getDb } from '../db.js';
import { touchProject } from '../access.js';
import { HttpError } from '../util.js';
import { fileReviewKind } from './agent/fileReview.js';
import { fileHash } from './agent/fileState.js';
import {
  loadReviewDraft, reviewRoundChanges, prepareReviewFiles, checkReviewFiles, reviewOwner, publishReviewDraft,
} from './agent/reviewDraft.js';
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

// A receipt names exactly the rows a task contributed to, even if a
// subsequent round adds more files to the same review.
function receipt(db, grantId, taskId) {
  const rows = db.prepare(`SELECT c.project_id, c.id, r.request_hash, f.file_path AS path, f.status
    FROM changeset_file_revisions r JOIN changeset_files f ON f.id=r.file_id
    JOIN changesets c ON c.id=f.changeset_id WHERE r.grant_id=? AND r.task_id=?
    ORDER BY f.id`).all(grantId, taskId);
  if (!rows.length) return null;
  const { project_id, request_hash, id } = rows[0];
  const status = rows.some(row => row.status === 'pending') ? 'pending'
    : rows.some(row => row.status === 'accepted') ? 'accepted' : 'reverted';
  const files = rows.map(row => ({ path: row.path, status: row.status, ...(row.id !== id && { proposalId: row.id }) }));
  return { project_id, request_hash, proposal: { id, status, files } };
}

export function mcpProposalStatus({ project, grantId, taskId }) {
  const db = taskDb(project, grantId, taskId);
  const row = receipt(db, grantId, taskId);
  return row?.project_id === project.id ? row.proposal : null;
}

export function resumeMcpDraft(project, grantId) {
  if (!grantId) throw new HttpError(403, '未授权的 MCP 连接');
  return loadReviewDraft(projectDb(project), project, grantId);
}

function prepareMcpFiles(input, extended, reviewBase) {
  const prepared = prepareReviewFiles(input, reviewBase);
  const round = reviewRoundChanges({ changesetBuffer: prepared.files, reviewBase });
  if (extended !== true) {
    const restricted = file => !/\.(tex|bib)$/i.test(file.path) || file.encoding === 'base64' || file.after === null;
    if (round.added.some(restricted) || round.revised.some(({ row, file }) => restricted(row) || (file && restricted(file))))
      throw new HttpError(400, 'MCP 只能新增或修改项目内的 UTF-8 .tex 和 .bib 文件');
  }
  return prepared;
}

// Use the same path, size, quota and baseline checks for the task's working
// buffer and its final submission, including a return to the saved version.
export function verifyMcpFiles(project, input, { extended = false, reviewBase } = {}) {
  const db = projectDb(project);
  checkReviewFiles(db, project, reviewOwner(db, project), prepareMcpFiles(input, extended, reviewBase), reviewBase);
}

// Called after the grant, task scope and successful compilation have been
// verified by the desktop host. The review and its provenance commit together.
export function submitMcpProposal({ project, user, grantId, taskId, files: input, extended = false, reviewBase }) {
  const db = taskDb(project, grantId, taskId);
  if (reviewBase && reviewBase.grantId !== grantId) throw new HttpError(403, '待审稿授权不匹配');
  const prepared = prepareMcpFiles(input, extended, reviewBase);
  const { files } = prepared;
  const { paths } = reviewRoundChanges({ changesetBuffer: files, reviewBase });
  if (!paths.length) throw new HttpError(400, '本轮没有新的修改');
  // Leave existing text-only task IDs compatible. Bound serialization of
  // larger binary/deletion snapshots without changing their byte identity.
  const identity = files.map(file => fileReviewKind(file)
    ? { ...file, before: fileHash(file.before), after: fileHash(file.after) } : file);
  const digest = fileHash(JSON.stringify(identity.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
  return withWorkAdmission(db, () => {
    const existing = receipt(db, grantId, taskId);
    if (existing) {
      if (reviewOwner(db, project).id !== user?.id) throw new HttpError(403, '当前项目不可写');
      if (existing.project_id !== project.id || existing.request_hash !== digest)
        throw new HttpError(409, '此 MCP 任务已提交，不能替换原提案');
      return existing.proposal;
    }

    const result = publishReviewDraft(db, project, prepared, reviewBase, { userId: user?.id, grantId, taskId, digest });
    if (!result.id) throw new HttpError(422, '没有可审阅的新修改');
    touchProject(project.id);
    return receipt(db, grantId, taskId).proposal;
  });
}
