import { projectDir } from '../config.js';
import { getDb } from '../db.js';
import { HttpError } from '../util.js';
import { flushProjectRooms } from '../collab.js';
import { assertStorageQuota } from '../quotas.js';
import { touchProject } from '../access.js';
import { withWorkAdmission } from './maintenance.js';
import { createChangeset, getChangeset } from './agent/changesets.js';
import { fileHash } from './agent/fileState.js';
import { MAX_BYTES, readSource } from './externalFiles.js';

function flush(projectId) {
  try { flushProjectRooms(projectId, { strict: true }); }
  catch { throw new HttpError(409, '协作内容尚未保存，请稍后重试'); }
}

export function readExternalFile(project, relative) {
  flush(project.id);
  const content = readSource(projectDir(project.id), relative);
  if (content === null) throw new HttpError(404, '文件不存在');
  return { path: relative, content, bytes: Buffer.byteLength(content), sha256: fileHash(content) };
}

function prepareChanges(project, input) {
  if (!Array.isArray(input) || !input.length || input.length > 20)
    throw new HttpError(400, '一次提案须包含 1 至 20 个文件');
  flush(project.id);
  const root = projectDir(project.id);
  const names = new Set();
  let beforeBytes = 0, afterBytes = 0;
  const files = input.map(item => {
    const { path: relative, content, baseSha256 } = item || {};
    if (typeof content !== 'string' || !content.isWellFormed() || content.includes('\0'))
      throw new HttpError(400, 'content 必须是完整的 UTF-8 文本');
    if (baseSha256 !== null && (typeof baseSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(baseSha256)))
      throw new HttpError(400, '请提供读取时的 baseSha256，新建文件请明确传入 null');
    const before = readSource(root, relative);
    if (fileHash(before) !== baseSha256)
      throw new HttpError(409, '文件已变化，请重新读取并合并修改：' + relative);
    const name = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if (names.has(name)) throw new HttpError(400, '提案内文件路径重复：' + relative);
    names.add(name);
    const size = Buffer.byteLength(content);
    beforeBytes += Buffer.byteLength(before ?? '');
    afterBytes += size;
    if (size > MAX_BYTES || beforeBytes > 2 * MAX_BYTES || afterBytes > 2 * MAX_BYTES)
      throw new HttpError(413, '单文件上限为 1 MiB，整批原文和新稿各不超过 2 MiB');
    return { path: relative, before, after: content };
  });
  for (const name of names) {
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      if (names.has(name.slice(0, i))) throw new HttpError(400, '同一提案内文件与目录路径冲突');
    }
  }
  return { files, growth: Math.max(0, afterBytes - beforeBytes) };
}

export function submitProposal({ project, user, info }, input) {
  // No await between reading the flushed Yjs baseline and recording the
  // proposal. Even a partial failure must leave no orphan review or chat.
  const { files, growth } = prepareChanges(project, input);
  const db = getDb();
  const digest = fileHash(JSON.stringify(files));
  return withWorkAdmission(db, () => {
    const existing = db.prepare(`SELECT c.id FROM external_proposals e JOIN changesets c ON c.id=e.changeset_id
      WHERE e.token_id=? AND e.request_hash=? AND c.project_id=? AND c.status='pending'`)
      .get(info.id, digest, project.id);
    if (existing) return { proposal: getChangeset(existing.id), duplicate: true };
    const { count } = db.prepare(`SELECT COUNT(*) AS count FROM external_proposals e JOIN changesets c ON c.id=e.changeset_id
      WHERE c.project_id=? AND c.status='pending'`).get(project.id);
    if (count >= 20) throw new HttpError(409, '请先在网页中处理已有的外部提案');
    assertStorageQuota(user, growth);
    const { id } = createChangeset({ projectId: project.id, chatId: null, files,
      diffLimits: { timeout: 150, maxEditLength: 4000 } });
    if (!id) throw new HttpError(422, '提案与正式文件相同，没有可审阅的修改');
    db.prepare('INSERT INTO external_proposals (changeset_id, token_id, agent_name, request_hash) VALUES (?, ?, ?, ?)')
      .run(id, info.id, info.name, digest);
    touchProject(project.id);
    return { proposal: getChangeset(id), duplicate: false };
  });
}

export function proposalStatus({ project, info }, id) {
  const row = /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) &&
    getDb().prepare(`SELECT c.id FROM external_proposals e JOIN changesets c ON c.id=e.changeset_id
      WHERE c.id=? AND c.project_id=? AND e.token_id=?`).get(Number(id), project.id, info.id);
  if (!row) throw new HttpError(404, '找不到此令牌提交的提案');
  return getChangeset(row.id);
}
