import { projectDir } from '../../config.js';
import { flushProjectRooms } from '../../collab.js';
import { HttpError } from '../../util.js';
import { fileReviewKind } from './fileReview.js';
import { fileHash } from './fileState.js';
import { MAX_BYTES, readSource, sourceTarget } from '../externalFiles.js';
import { mergeProposalText } from '../textEdits.js';
import { assertStorageQuota } from '../../quotas.js';
import { MAX_DELETION_BYTES, projectAssetTarget, readDeletionTarget } from './deletePolicy.js';
import { filterMeaningfulChanges, persistReviewRound } from './changesets.js';

// Keep the server's observation separate from the mutable working buffer.
// A file decision can change the pending set without bumping proposal_revision.
function pendingRows(db, projectId, grantId, content = false) {
  return db.prepare(`SELECT f.id, f.file_path AS path, c.id AS changesetId, c.proposal_revision AS revision
    ${content ? ', f.before_content AS [before], f.after_content AS [after], f.content_encoding AS encoding' : ''}
    FROM changesets c JOIN changeset_files f ON f.changeset_id=c.id
    WHERE c.project_id=? AND c.manual_only=1 AND c.status='pending' AND f.status='pending' AND f.applied=0
      AND (? IS NULL OR NOT EXISTS (
        SELECT 1 FROM changeset_files g JOIN changeset_file_revisions r ON r.file_id=g.id
        WHERE g.changeset_id=c.id AND r.grant_id<>?
      ))
    ORDER BY f.id`).all(projectId, grantId, grantId);
}

export function loadReviewDraft(db, project, grantId) {
  const rows = pendingRows(db, project.id, grantId, true);
  // Mirror the review editor when the author saved an independent change
  // between tasks. Overlaps still need an explicit, verified rebase.
  if (rows.length) flushProjectRooms(project.id, { strict: true });
  const root = projectDir(project.id);
  for (const row of rows) {
    if (fileReviewKind(row) || row.before === null) continue;
    const current = readSource(root, row.path);
    if (current === null || current === row.before) continue;
    const merged = mergeProposalText(row.before, row.after, current);
    if (!merged.overlap) {
      row.before = current;
      row.after = merged.content;
    }
  }
  const inherited = new Map(rows.map(row => [row.path, row]));
  const changesetBuffer = rows.map(({ path, before, after, encoding }) => ({ path, before, after, encoding }));
  return { reviewBase: { projectId: project.id, grantId, inherited }, changesetBuffer };
}

// A restored original disappears from the working buffer. It still counts as
// a change to the pending draft and requires the same compile and version checks.
export function reviewRoundChanges({ changesetBuffer, reviewBase }) {
  const previous = reviewBase?.inherited;
  const current = new Map(changesetBuffer.map(file => [file.path, file]));
  const added = changesetBuffer.filter(file => !previous?.has(file.path));
  const revised = [];
  for (const row of previous?.values() || []) {
    const file = current.get(row.path);
    if (!file || file.after !== row.after || file.before !== row.before || (file.encoding || 'utf8') !== row.encoding)
      revised.push({ row, file });
  }
  return { added, revised, paths: [...added.map(file => file.path), ...revised.map(({ row }) => row.path)] };
}

export function reviewIsCurrent(db, project, base) {
  if (!base) return true;
  if (base.projectId !== project.id) throw new HttpError(409, '待审稿不属于当前项目。');
  const rows = pendingRows(db, project.id, base.grantId);
  return rows.length === base.inherited.size && rows.every(row => {
    const prior = base.inherited.get(row.path);
    return prior?.id === row.id && prior.revision === row.revision;
  });
}

// Commits must match the snapshot that was actually edited/compiled.
// Only between operations can a live reader move to a newer revision.
export function checkReviewBase(db, project, base) {
  if (!reviewIsCurrent(db, project, base))
    throw Object.assign(new HttpError(409, '任务期间待审稿已更新，请重新读取最新稿件后继续。'), { code: 'REVIEW_CHANGED' });
}

function sameReviewFile(a, b) {
  return a?.id === b?.id && a?.before === b?.before && a?.after === b?.after && a?.encoding === b?.encoding;
}

// Plan before mutating either the private checkpoint or the tool context.
// The three sides are the previous published draft, this run's edits, and
// the new published draft (or the saved file if the author settled it).
export function refreshReviewDraft(db, project, base, files, currentFile) {
  if (reviewIsCurrent(db, project, base)) return null;
  const { reviewBase } = loadReviewDraft(db, project, base.grantId);
  const next = reviewBase.inherited;
  const paths = new Set([...base.inherited.keys(), ...next.keys()]);
  const working = new Map(files.map(file => [file.path, file]));
  const changed = [], conflicts = [];
  for (const path of paths) {
    const old = base.inherited.get(path), incoming = next.get(path);
    if (sameReviewFile(old, incoming)) continue;
    changed.push(path);
    const local = working.get(path);
    if (incoming) working.set(path, { path, before: incoming.before, after: incoming.after, encoding: incoming.encoding });
    else working.delete(path);
    // A missing working entry for an inherited file means that the agent
    // explicitly returned the draft to the saved version.
    if ((!old && !local) || (old && local && local.after === old.after && local.before === old.before)) continue;
    if ([old, incoming, local].some(file => file && fileReviewKind(file))) {
      conflicts.push(path);
      continue;
    }
    const original = old ? old.after : local.before;
    const mine = local ? local.after : old.before;
    const before = incoming ? incoming.before : readSource(projectDir(project.id), path);
    const latest = incoming ? incoming.after : before;
    if (mine === latest || mine === original) continue;
    let after = mine;
    if (latest !== original) {
      const merged = [original, mine, latest].includes(null) ? null : mergeProposalText(original, mine, latest);
      if (!merged || merged.overlap) {
        conflicts.push(path);
        continue;
      }
      after = merged.content;
    }
    if (before === after) working.delete(path);
    else working.set(path, { path, before, after, encoding: 'utf8' });
  }
  if (conflicts.length) throw Object.assign(
    new HttpError(409, '待审稿与本轮未提交的修改有重叠，无法自动合并。'),
    { code: 'DRAFT_REVIEW_CONFLICT', paths: conflicts });
  let currentContent;
  if (changed.includes(currentFile)) {
    const active = next.get(currentFile);
    if ((active || base.inherited.get(currentFile)).encoding === 'base64') currentContent = '';
    else currentContent = (active ? active.before : readSource(projectDir(project.id), currentFile)) ?? '';
  }
  return { reviewBase, files: [...working.values()], changed, currentContent };
}

export function installReviewRefresh(ctx, { files, changed, currentContent }) {
  ctx.changesetBuffer.splice(0, ctx.changesetBuffer.length, ...files);
  for (const path of changed) {
    for (const evidence of [ctx.reads, ctx.fileObservations, ctx.readEvidence, ctx.shortenedReadPaths,
      ctx.readShortenVersion, ctx.evidence?.readPaths]) evidence?.delete(path);
    ctx.fileReads?.delete(`effective:${path}`);
    ctx.fileReads?.delete(`project:${path}`);
  }
  if (currentContent !== undefined) ctx.currentContent = currentContent;
  ctx.executionRecovery?.reset();
}

export function reviewFingerprint(base) {
  if (!base) return null;
  return fileHash(JSON.stringify([...base.inherited.values()].map(row =>
    [row.id, row.revision, fileHash(row.before), fileHash(row.after)])));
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

export function prepareReviewFiles(input, base) {
  if (!Array.isArray(input))
    throw new HttpError(400, '一次提案须包含 1 至 20 个文件');
  const paths = new Set();
  let count = 0, original = 0, proposed = 0, originalAssets = 0, proposedAssets = 0;
  const files = input.map(item => {
    const { path, before, after, encoding = 'utf8' } = item || {};
    if (typeof path !== 'string' || !['utf8', 'base64'].includes(encoding) || (before === null && after === null))
      throw new HttpError(400, '无效的提案文件');
    const previous = base?.inherited.get(path);
    const unchanged = previous && previous.before === before && previous.after === after && previous.encoding === encoding;
    const key = pathKey(path);
    if (paths.has(key)) throw new HttpError(400, '提案内文件路径重复');
    paths.add(key);
    const file = { path, before, after, ...(encoding === 'base64' && { encoding }) };
    if (unchanged) return file;
    if (++count > 20) throw new HttpError(400, '每轮最多修改 20 个文件');
    const from = snapshotBytes(before, encoding), to = snapshotBytes(after, encoding);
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

export function reviewOwner(db, project) {
  const owner = db.prepare(`SELECT u.*,p.main_file FROM users u JOIN projects p ON p.owner_id=u.id
    WHERE p.id=? AND p.archived=0 AND p.deleted=0 AND u.status='active'`).get(project.id);
  if (!owner) throw new HttpError(403, '当前项目不可写');
  return owner;
}

export function checkReviewFiles(db, project, owner, { files, growth }, base) {
  const root = projectDir(project.id);
  const live = { main_file: owner.main_file };
  flushProjectRooms(project.id, { strict: true });
  checkReviewBase(db, project, base);
  const pending = db.prepare(`SELECT f.id, f.file_path FROM changeset_files f JOIN changesets c ON c.id=f.changeset_id
    WHERE c.project_id=? AND f.status='pending'`).all(project.id)
    .filter(row => base?.inherited.get(row.file_path)?.id !== row.id).map(row => pathKey(row.file_path));
  const check = new Map(files.map(file => [file.path, file]));
  for (const row of base?.inherited.values() || []) {
    if (!check.has(row.path)) check.set(row.path, row);
  }
  for (const file of check.values()) {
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

// Both task types publish the exact draft they observed. Approval state
// belongs to the project, independent of the lifetime of a chat or a grant.
export function publishReviewDraft(db, project, prepared, base, author) {
  const owner = reviewOwner(db, project);
  if (owner.id !== author.userId) throw new HttpError(403, '当前项目不可写');
  checkReviewFiles(db, project, owner, prepared, base);
  const changesetBuffer = filterMeaningfulChanges(prepared.files);
  const round = reviewRoundChanges({ changesetBuffer, reviewBase: base });
  if (!round.paths.length) return { id: null, ids: [] };
  const ids = persistReviewRound(db, project.id, round, author);
  return { id: ids[0], ids };
}
