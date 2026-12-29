import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../util.js';
import { checkedDirectory } from './desktopTexCatalog.js';
import { McpError } from './desktopMcpTasks.js';

// Only the authenticated WebView can update this snapshot. It is intentionally
// ephemeral. An editor restored in the background is not the active tab.
export function desktopMcpWorkspace(db, user, now = Date.now) {
  let latest = -1, updated = 0, active = null, open = new Set(), files = new Map(), editor = null;
  const id = value => typeof value === 'string' && value.trim() && value.length <= 128;
  const relative = value => typeof value === 'string' && value.isWellFormed() && !/[\\:\x00-\x1f]/.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..');
  const fresh = () => now() - updated <= 90_000;
  const byName = db.prepare('SELECT id,public_id FROM projects WHERE owner_id=? AND name=? AND deleted=0 AND archived=0');
  return {
    update({ activeProjectId, openProjectIds, activeFiles = {}, sequence } = {}) {
      if (!Number.isSafeInteger(sequence) || sequence < 0 || !Array.isArray(openProjectIds) ||
          !activeFiles || typeof activeFiles !== 'object' || Array.isArray(activeFiles) ||
          !openProjectIds.every(id) || (activeProjectId !== null &&
            (!id(activeProjectId) || !openProjectIds.includes(activeProjectId)))) {
        throw new HttpError(400, '无效的桌面工作区状态。');
      }
      if (sequence <= latest) return;
      const nextOpen = new Set(openProjectIds);
      const nextFiles = new Map(Object.entries(activeFiles));
      for (const [projectId, file] of nextFiles) {
        if (!nextOpen.has(projectId) || !relative(file)) throw new HttpError(400, '无效的当前项目文件。');
      }
      // Keep the same generation across heartbeats, but not across A → B → A.
      const file = nextFiles.get(activeProjectId);
      if (!file) editor = null;
      else if (!fresh() || editor?.projectId !== activeProjectId || editor.activeFile !== file)
        editor = { projectId: activeProjectId, activeFile: file };
      latest = sequence;
      active = activeProjectId;
      open = nextOpen;
      files = nextFiles;
      updated = now();
    },
    currentFile(publicId) {
      return fresh() ? files.get(publicId) ?? null : null;
    },
    activeEditor(publicId) {
      return fresh() && editor?.projectId === publicId ? editor : null;
    },
    target(name) {
      // Keep-alive timers in background WebViews may be coalesced to 60 s.
      if (!active || !fresh()) throw new McpError('NO_ACTIVE_PROJECT',
        '请先在 CoreLatex 桌面版打开并选中一个项目，再开始任务。');
      if (name === undefined) return active;
      const matches = byName.all(user.id, name).filter(p => open.has(p.public_id));
      if (!matches.length) throw new McpError('PROJECT_NOT_OPEN', '没有同名的已打开项目。请在桌面版打开目标项目。');
      if (matches.length > 1) throw new McpError('AMBIGUOUS_PROJECT',
        '有多个同名项目。请在桌面版选中目标项目，再省略 projectName 开始任务。');
      return matches[0].public_id;
    },
  };
}

// Discovery is opt-in and limited to this Windows user. Neither the installer
// nor the agent's configuration contains a desktop-window key or a project token.
function discoveryFile() {
  const dir = process.env.CORELATEX_MCP_PROFILE_DIR ||
    (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'CoreLatex', 'MCP'));
  if (!dir || !path.isAbsolute(dir)) throw new HttpError(503, '找不到当前用户的 MCP 配置目录。');
  return path.join(dir, 'active.json');
}

export function publishMcpProfile(token) {
  const file = discoveryFile(), dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkedDirectory(dir);
  const tmp = path.join(dir, randomUUID() + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, token }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function clearMcpProfile(token) {
  // A previous process must never erase a newer profile on its way out.
  try {
    const file = discoveryFile();
    checkedDirectory(path.dirname(file));
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 512 && JSON.parse(fs.readFileSync(file, 'utf8')).token === token)
      fs.unlinkSync(file);
  } catch { /* Revocation still closes the pipe and invalidates the grant. */ }
}
