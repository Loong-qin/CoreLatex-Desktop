import fs from 'node:fs';
import path from 'node:path';
import { DESKTOP, PROJECTS_DIR, projectDir } from '../config.js';
import { getDb } from '../db.js';
import { requireProjectAccess } from '../access.js';
import { assertCanCreateProject } from '../quotas.js';
import { refreshProjectRoomPermissions } from '../collab.js';
import { HttpError, newPublicId, safeJoin, toPosix } from '../util.js';
import { cancelProjectRuns } from './agent/runs.js';
import { DEFAULT_TEX_VERSION, resolveTexRuntime } from './texRuntimes.js';

function projectName(value) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0'))
    throw new HttpError(400, '请提供有效的项目名');
  const name = value.trim();
  if (!name) throw new HttpError(400, '项目名不能为空');
  if (name.length > 120) throw new HttpError(400, '项目名最多 120 个字符');
  return name;
}

const NEW_PROJECT_TEX = `\\documentclass[11pt]{article}
\\usepackage{amsmath,amssymb}
\\usepackage{graphicx}
\\title{New Project}
\\author{}
\\date{\\today}

\\begin{document}
\\maketitle

\\section{Introduction}
Hello, CoreLatex!

\\end{document}
`;

export function writeStarter(dir, id, name) {
  const escapes = { '\\': '\\textbackslash{}', '^': '\\textasciicircum{}', '~': '\\textasciitilde{}' };
  const title = name.replace(/\s+/g, ' ').replace(/[\\{}%#$&_^~]/g, c => escapes[c] || '\\' + c);
  let source = NEW_PROJECT_TEX.replace('New Project', () => title);
  if (DESKTOP && /[^\x00-\x7f]/.test(name)) {
    source = source.replace('[11pt]{article}', '[11pt,fontset=yinshui]{ctexart}');
    getDb().prepare("UPDATE projects SET compile_engine = 'xelatex' WHERE id = ?").run(id);
  }
  fs.writeFileSync(path.join(dir, 'main.tex'), source, { flag: 'wx' });
}

// Allocate the row and its own directory together. ZIP imports supply their
// own sources, then use the same starter only if the archive has no TeX file.
export function createProject(user, title, { importing = false } = {}) {
  const db = getDb();
  let created;
  try {
    return db.transaction(() => {
      assertCanCreateProject(user);
      const name = projectName(title);
      if (DESKTOP && (!fs.lstatSync(PROJECTS_DIR).isDirectory() || path.relative(PROJECTS_DIR, fs.realpathSync.native(PROJECTS_DIR))))
        throw new HttpError(409, '项目目录不能使用链接或目录联接');
      const { lastInsertRowid: id } = db.prepare('INSERT INTO projects (name, owner_id, public_id, tex_version) VALUES (?,?,?,?)')
        .run(name, user.id, newPublicId(), DEFAULT_TEX_VERSION);
      const dir = projectDir(id);
      fs.mkdirSync(dir);
      created = dir;
      if (!importing) writeStarter(dir, id, name);
      return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    }).immediate();
  } catch (error) {
    // Never remove or reuse a directory left by an earlier project.
    if (created) fs.rmSync(created, { recursive: true, force: true });
    if (error.code === 'EEXIST') throw new HttpError(409, '项目目录已存在，无法创建项目，请先核对数据目录');
    if (error.code === 'ENOSPC') throw new HttpError(507, '磁盘空间不足，无法创建项目');
    throw error;
  }
}

export function updateProjectSettings(user, publicId, { name, mainFile, compileEngine, texVersion }) {
  const { project, access } = requireProjectAccess(user, publicId, { write: true });
  if (access !== 'owner') throw new HttpError(403, '仅拥有者可修改项目设置');
  if (texVersion !== undefined) resolveTexRuntime(texVersion);
  if (name !== undefined) name = projectName(name);
  if (mainFile !== undefined) {
    mainFile = toPosix(String(mainFile));
    const file = safeJoin(projectDir(project.id), mainFile);
    if (!/\.tex$/i.test(mainFile)) throw new HttpError(400, '主文件必须是 .tex 文件');
    if (!fs.existsSync(file)) throw new HttpError(404, '主文件不存在：' + mainFile);
  }
  if (compileEngine !== undefined && !['xelatex', 'pdflatex', 'lualatex'].includes(compileEngine))
    throw new HttpError(400, '不支持的编译引擎');
  // Validate all fields before changing any of them, including the title.
  return getDb().prepare(`UPDATE projects SET name = ?, main_file = ?, compile_engine = ?,
    tex_version = ?, updated_at = datetime('now') WHERE id = ? RETURNING *`)
    .get(name ?? project.name, mainFile ?? project.main_file, compileEngine ?? project.compile_engine,
      texVersion ?? project.tex_version, project.id);
}

export function renameProject(user, publicId, newName) {
  return updateProjectSettings(user, publicId, { name: newName ?? '' });
}

// Reversible state changes only. Archiving and moving to trash revoke write
// access before stopping runs, so no new affected runs can start in between.
export async function changeProjectState(user, publicId, action) {
  const { project, access } = requireProjectAccess(user, publicId, { write: action === 'archive' });
  const db = getDb();
  let row;
  switch (action) {
    case 'archive':
      row = db.prepare('UPDATE projects SET archived = 1 WHERE id = ? RETURNING *').get(project.id);
      break;
    case 'unarchive':
      if (access !== 'owner' && access !== 'editor') throw new HttpError(403, '无权取消归档');
      row = db.prepare('UPDATE projects SET archived = 0 WHERE id = ? RETURNING *').get(project.id);
      break;
    case 'delete':
      if (access !== 'owner') throw new HttpError(403, '仅拥有者可删除项目');
      row = db.prepare("UPDATE projects SET deleted = 1, updated_at = datetime('now') WHERE id = ? RETURNING *").get(project.id);
      break;
    case 'restore':
      if (access !== 'owner') throw new HttpError(403, '仅拥有者可恢复项目');
      row = db.prepare('UPDATE projects SET deleted = 0 WHERE id = ? RETURNING *').get(project.id);
      break;
    default:
      throw new HttpError(400, '不支持的项目操作');
  }
  refreshProjectRoomPermissions(project.id);
  if (action === 'archive' || action === 'delete') await cancelProjectRuns(project.id);
  return row;
}
