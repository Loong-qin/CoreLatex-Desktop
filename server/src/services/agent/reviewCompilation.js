import { getDb } from '../../db.js';
import { HttpError } from '../../util.js';
import { reviewCompileFile } from './changesets.js';

const pathKey = name => process.platform === 'win32' ? name.toLowerCase() : name;

// Read the pending set inside the project's compile queue. Only the desktop
// editor opts in. Agent tasks still compile their own private working buffers.
export function prepareReviewCompilation(projectId, drafts = []) {
  if (!Array.isArray(drafts)) throw new HttpError(400, '无效的审阅草稿列表');
  const edits = new Map();
  for (const draft of drafts) {
    if (typeof draft?.filePath !== 'string' || !draft.filePath || edits.has(draft.filePath)
        || !Array.isArray(draft.edits) || !draft.edits.length)
      throw new HttpError(400, '请按文件提交审阅草稿中的修改块');
    edits.set(draft.filePath, draft);
  }

  // Track revisions and decisions without loading every attachment twice.
  const pending = getDb().prepare(`SELECT c.id, c.proposal_revision, f.id AS fileId, f.file_path AS filePath,
      f.applied, r.revision FROM changesets c JOIN changeset_files f ON f.changeset_id=c.id
    LEFT JOIN review_bases r ON r.project_id=c.project_id AND r.file_path=f.file_path
    WHERE c.project_id=? AND c.status='pending' AND f.status='pending'
      AND NOT EXISTS (SELECT 1 FROM external_proposals e WHERE e.changeset_id=c.id)
    ORDER BY f.id`);
  const rows = pending.all(projectId);
  // Multiple applied rounds are one rolling review. Their text already lives
  // on disk, so only a local draft needs a replacement in the preview tree.
  const files = new Map();
  for (const row of rows) {
    if (row.applied && !edits.has(row.filePath)) continue;
    const key = pathKey(row.filePath);
    const other = files.get(key);
    if (other && !(other.applied && row.applied))
      throw new HttpError(409, '同一文件有多份待审修改，请先核对：' + row.filePath);
    files.set(key, row);
  }
  for (const filePath of edits.keys()) {
    if (files.get(pathKey(filePath))?.filePath !== filePath)
      throw new HttpError(409, '审阅草稿已过期，请核对：' + filePath);
  }
  if (!files.size) return null;
  return {
    staged: Array.from(files.values(), row => reviewCompileFile(projectId, row, edits.get(row.filePath))),
    assertCurrent() {
      if (JSON.stringify(rows) !== JSON.stringify(pending.all(projectId)))
        throw new HttpError(409, '编译期间待审内容已变化，请重新编译。');
    },
  };
}
