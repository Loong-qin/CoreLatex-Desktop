import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { getDb } from '../db.js';
import { requireProjectAccess } from '../access.js';
import { HttpError } from '../util.js';

const router = Router({ mergeParams: true });
const SCOPES = ['read', 'propose', 'compile'];
const digest = token => createHash('sha256').update(token).digest('hex');

function tokenInfo(row) {
  return {
    id: row.id, name: row.name, scopes: row.scopes.split(' '),
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

// Management is mounted behind the regular web session. An agent credential
// cannot mint credentials, even if its project owner is an administrator.
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const { project, access } = requireProjectAccess(req.user, req.params.id, { write: req.method === 'POST' });
  if (access !== 'owner') throw new HttpError(403, '仅项目拥有者可管理外部智能体令牌');
  req.project = project;
  next();
});

router.get('/', (req, res) => {
  const tokens = getDb().prepare(`SELECT id, name, scopes, created_at, expires_at FROM project_agent_tokens
    WHERE project_id = ? AND expires_at > ? ORDER BY id DESC`).all(req.project.id, Date.now());
  res.json({ tokens: tokens.map(tokenInfo) });
});

router.post('/', (req, res) => {
  const { name, scopes = ['read'], expiresInDays = 7 } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60 || !name.isWellFormed() || /[\x00-\x1f\x7f]/.test(name))
    throw new HttpError(400, '令牌名称须为 1 至 60 个字符');
  if (!Array.isArray(scopes) || !scopes.includes('read') || scopes.some(scope => !SCOPES.includes(scope)))
    throw new HttpError(400, '令牌必须包含 read 权限，可选 propose 和 compile');
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 90)
    throw new HttpError(400, '令牌有效期须为 1 至 90 天的整数');

  const db = getDb();
  const token = 'clx_' + randomBytes(32).toString('base64url');
  const now = Date.now();
  const info = db.transaction(() => {
    db.prepare('DELETE FROM project_agent_tokens WHERE project_id = ? AND expires_at <= ?').run(req.project.id, now);
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM project_agent_tokens WHERE project_id = ?').get(req.project.id);
    if (count >= 20) throw new HttpError(409, '每个项目最多保留 20 个有效令牌，请先撤销不用的令牌');
    const row = db.prepare(`INSERT INTO project_agent_tokens (project_id, user_id, token_hash, name, scopes, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, name, scopes, created_at, expires_at`)
      .get(req.project.id, req.user.id, digest(token), name.trim(), SCOPES.filter(s => scopes.includes(s)).join(' '),
        now, now + expiresInDays * 86400000);
    return tokenInfo(row);
  }).immediate();
  res.status(201).json({ token, info });
});

router.delete('/:tokenId', (req, res) => {
  const id = Number(req.params.tokenId);
  if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== req.params.tokenId ||
      !getDb().prepare('DELETE FROM project_agent_tokens WHERE id = ? AND project_id = ?').run(id, req.project.id).changes)
    throw new HttpError(404, '令牌不存在或已撤销');
  res.json({ ok: true });
});

export default router;

// This credential is opaque, never a session JWT. The target project is
// derived only from its database record, never from client-supplied IDs.
export function authenticateAgent(header, scope) {
  const token = /^Bearer (clx_[A-Za-z0-9_-]{43})$/.exec(header || '')?.[1];
  const db = getDb();
  const row = token && db.prepare(`SELECT t.*, p.public_id FROM project_agent_tokens t
    JOIN projects p ON p.id = t.project_id WHERE t.token_hash = ? AND t.expires_at > ?`).get(digest(token), Date.now());
  if (!row) throw new HttpError(401, '外部智能体令牌无效、已过期或已撤销');
  const info = tokenInfo(row);
  if (!info.scopes.includes(scope)) throw new HttpError(403, '令牌缺少权限 ' + scope);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (user?.status !== 'active') throw new HttpError(403, '令牌所属账号不可用');
  const { project, access } = requireProjectAccess(user, row.public_id, { write: scope !== 'read' });
  if (access !== 'owner' || project.deleted || project.archived)
    throw new HttpError(403, '项目已不可用或没有访问权限');
  return { project, user, info };
}
