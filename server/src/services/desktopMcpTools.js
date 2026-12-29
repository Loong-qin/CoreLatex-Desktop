// Only named desktop tools can cross the pipe. Keep the task's file reads,
// staged files and compile cache shared with CoreAgent's own implementations.
import fs from 'node:fs';
import path from 'node:path';
import { assetFormats } from '../../mcp/corelatex-mcp.mjs';
import { getDb } from '../db.js';
import { SKILLS_DIR } from '../config.js';
import { HttpError } from '../util.js';
import { executeTool, rememberWorkspaceReads, expireWorkspaceReads } from './agent/tools.js';
import { listSkills, skillFileList } from './agent/skills.js';
import { collaborationPolicy } from './agent/orchestrationPolicy.js';
import { isManuscriptTask } from './agent/manuscriptScope.js';
import { scriptsAllowed } from './desktopToolchain.js';
import { sourceTarget } from './externalFiles.js';
import { verifyMcpFiles } from './desktopMcpProposals.js';
import { fileHash } from './agent/fileState.js';
import { runMcpCollaboration } from './desktopMcpCollaboration.js';

const basic = new Set(['connect_task', 'get_task_context', 'list_files', 'read_file', 'edit_draft',
  'compile_and_preview', 'inspect_runtime_resources', 'search_tex_packages', 'install_tex_packages',
  'finish_task', 'task_status', 'discard_task']);
const extra = new Set(['read_workspace', 'view_image', 'get_document_context', 'read_skill', 'read_project_memory',
  'get_editor_context', 'edit_selection', 'inspect_file',
  'web_search', 'web_fetch', 'write_file', 'edit_file', 'delete_file', 'copy_to_project', 'import_asset', 'save_project_memory',
  'install_python_packages', 'install_tex_runtime', 'run_in_workspace', 'run_skill_script',
  'plan_task_graph', 'run_agent_graph', 'report_progress', 'ask_user', 'run_parallel_edits']);
const edits = new Set(['edit_file', 'write_file', 'delete_file', 'copy_to_project', 'run_parallel_edits']);
const writes = new Set([...edits, 'edit_draft', 'edit_selection', 'import_asset', 'install_tex_packages', 'install_python_packages',
  'install_tex_runtime', 'run_in_workspace', 'run_skill_script', 'save_project_memory']);
const scripts = new Set(['run_in_workspace', 'run_skill_script']);
const web = new Set(['web_search', 'web_fetch']);
const graphs = new Set(['plan_task_graph', 'run_agent_graph']);

export function mcpSettings(user, extended) {
  if (!extended) return { config: {}, skills: [] };
  const row = getDb().prepare('SELECT agent_config FROM settings WHERE user_id=?').get(user.id);
  let raw;
  try { raw = JSON.parse(row?.agent_config || '{}') || {}; } catch { raw = { allowWebAccess: false }; }
  const policy = collaborationPolicy(raw);
  // Never export provider credentials, user secrets, or unrecognized settings.
  return {
    config: { allowWebAccess: raw.allowWebAccess !== false, allowRunScripts: scriptsAllowed(raw),
      confirmBeforeApply: raw.confirmBeforeApply === true, collaborationTier: policy.tier,
      maxModelConcurrency: policy.maxConcurrency, orchestrationBudgetUsd: policy.budgetUsd },
    skills: listSkills(user.id).filter(s => s.enabled).map(({ name, description }) => ({ name, description })),
  };
}

export function permissions(task, config) {
  const mode = task.intent, extended = !!task.extended;
  const policy = collaborationPolicy(config);
  const allowScripts = extended && mode === 'repair' && scriptsAllowed(config) && !config.confirmBeforeApply;
  const allowWeb = extended && config.allowWebAccess !== false;
  const tools = [...basic, ...(extended ? extra : [])].filter(name =>
    (mode === 'repair' || !writes.has(name)) && (allowScripts || !scripts.has(name)) &&
    (allowWeb || !web.has(name)) && (policy.enabled || !graphs.has(name)) &&
    (policy.parallelEdits || name !== 'run_parallel_edits'));
  return { mode, extended, scripts: allowScripts, web: allowWeb, collaboration: extended ? policy.tier : 'off', tools,
    ...(extended && { filePaging: true }), ...(tools.includes('import_asset') && { assetFormats }) };
}

export async function authorizeTool(task, name, args, ErrorType) {
  if (!basic.has(name) && !extra.has(name)) throw new ErrorType('UNKNOWN_TOOL', '未开放该操作。');
  if (writes.has(name) && task.intent !== 'repair') throw new ErrorType('READ_ONLY', '只读任务不能修改草稿、工作区、记忆或安装依赖。');
  // Load the same schema as the standalone client, including nested objects.
  // The pipe is also reachable by other clients, so validate again here.
  const { validateToolArguments, usesExtendedArguments } = await import('../../mcp/corelatex-mcp.mjs');
  if (!task.extended && (extra.has(name) || usesExtendedArguments(name, args)))
    throw new ErrorType('EXTENDED_REQUIRED', '请在桌面版 MCP 授权中启用「完整工具」。');
  if (!task.permissions.tools.includes(name))
    throw new ErrorType('TOOL_DISABLED', '此操作受当前智能体设置限制，请核对脚本、确认模式、联网或协作设置。');
  // Local paths stay in the plugin. The importer validates its two private
  // wire formats instead of accepting the public tool's localPath here.
  const message = name === 'import_asset' ? null : validateToolArguments(name, args);
  if (message) throw new ErrorType('INVALID_ARGUMENTS', message);
  task.mcpAccess();
}

export function taskState(project, goal) {
  return { db: getDb(), workspaceDir: path.join(project, '_workspace'), manuscriptTask: () => isManuscriptTask(goal),
    reads: new Map(), fileReads: new Map(), fileObservations: new Map(), readEvidence: new Map(),
    workspaceReadVersions: new Map(), shortenedReadPaths: new Set(), readShortenVersion: new Map(),
    version: 0, answers: [], vision: true };
}

export function invalidateDraft(task) {
  task.version++;
  task.compilationCache.invalidate();
  task.compile = null;
  task.resolved.clear();
}

function requireDirectory(root) {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new HttpError(403, '不能访问链接目录。');
  return !!stat;
}
function checkPath(task, relative) {
  if (typeof relative !== 'string' || relative.trim() !== relative ||
      /[\\:*?"<>|\x00-\x1f]/.test(relative) || relative.split('/').some(p =>
        !p || p.startsWith('.') || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p)))
    throw new HttpError(400, '请使用列表中项目内的规范相对路径。');
  requireDirectory(task.projectDir);
  if (relative.startsWith('_workspace/')) {
    if (requireDirectory(task.workspaceDir)) sourceTarget(task.workspaceDir, relative.slice(11));
  } else sourceTarget(task.projectDir, relative);
}
function checkTargets(task, name, args) {
  if (args.path != null) checkPath(task, args.path);
  if (name === 'copy_to_project') {
    checkPath(task, args.targetPath);
    const from = args.workspacePath.replace(/^_workspace\//, '');
    checkPath(task, '_workspace/' + from);
    args.workspacePath = from;
  }
  if (name === 'read_workspace' || name === 'run_in_workspace') {
    requireDirectory(task.projectDir);
    requireDirectory(task.workspaceDir);
  }
  if (name === 'run_parallel_edits') {
    for (const branch of args.tasks) for (const scope of branch.scope) checkPath(task, scope.path);
  }
  if (name === 'read_skill' || name === 'run_skill_script') {
    const skill = args.skill ?? args.name;
    if (!task.skills.some(item => item.name === skill)) throw new HttpError(403, '技能不存在或已停用。');
    const root = path.join(SKILLS_DIR, String(task.user.id), skill);
    sourceTarget(root, name === 'read_skill' ? 'SKILL.md' : args.script);
    if (name === 'read_skill' && args.file) {
      for (const part of args.file.split(/[,;\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 40)) {
        const sibling = part.match(/^\.\.\/([^/]+)\/(.+)$/);
        const target = sibling?.[1] ?? skill, rel = sibling?.[2] ?? part;
        if (!task.skills.some(item => item.name === target)) throw new HttpError(403, '关联技能不存在或已停用。');
        const dir = path.join(SKILLS_DIR, String(task.user.id), target);
        requireDirectory(dir);
        if (!rel.endsWith('/')) sourceTarget(dir, rel);
        else for (const file of skillFileList(task.user.id, target)) {
          if (file.startsWith(rel)) sourceTarget(dir, file);
        }
      }
    }
  }
}

function readArgs({ startLine, endLine, ...input }) {
  if (startLine === undefined && endLine === undefined) return input;
  if (input.offset != null || input.limit != null || input.find != null || endLine < (startLine ?? 1))
    throw new HttpError(400, '行范围无效，请只选一种分页方式。');
  input.offset = startLine ?? 1;
  if (endLine !== undefined) input.limit = endLine - input.offset + 1;
  return input;
}

async function readText(task, args) {
  checkPath(task, args.path);
  const presentation = {};
  // Never count an undelivered excerpt as an observed file version.
  const ctx = { ...task, presentation };
  const keys = ['reads', 'fileReads', 'fileObservations', 'readEvidence', 'shortenedReadPaths'];
  for (const key of keys) ctx[key] = task[key] instanceof Set ? new Set(task[key]) : new Map(task[key]);
  const output = await executeTool('read_file', readArgs(args), ctx);
  if (output?.error) return output;
  const info = presentation.read;
  const { text, ...metadata } = typeof output === 'string' ? {} : output;
  const result = { ...metadata, path: args.path, content: info?.content ?? text ?? '',
    version: info?.contentHash ?? metadata.contentHash, startLine: info?.start, endLine: info?.end,
    totalLines: info?.totalLines ?? metadata.totalLines, staged: info?.staged ?? metadata.staged };
  if (Buffer.byteLength(JSON.stringify(result)) > 7 * 1024 * 1024)
    return { code: 'RESPONSE_TOO_LARGE', error: '读取范围过大，任务仍在。请使用 read_file 的 offset、limit 分段读取。' };
  for (const key of keys) task[key] = ctx[key];
  return result;
}

function checkOutput(out, ErrorType) {
  if (out?.error) throw new ErrorType(out.code || 'TOOL_FAILED', String(out.error)
    .replace(/[a-z]:[\\/][^\r\n]*/gi, '[本机路径]').slice(0, 4000));
}

export async function runDesktopTool(task, name, input, grant, ErrorType) {
  const { project, taskId, signal } = task;
  const args = { ...input };
  if (name === 'report_progress') return { result: grant.reportProgress(project, taskId, args.summary) };
  if (name === 'ask_user') {
    const reply = await grant.askUser(project, taskId, args, signal);
    // A style or memory change while waiting must not consume the author's answer.
    signal.throwIfAborted();
    grant.current(project);
    task.answers.push({ question: args.question, answer: reply.answer });
    task.version++;
    task.graph = null;
    task.mcpAccess();
    return { result: reply };
  }
  if (name === 'get_document_context' || name === 'read_file') {
    const doc = name === 'get_document_context';
    const file = doc ? grant.currentFile(project) : args.path;
    if (!file) return { result: { file: null, content: '' } };
    const read = await readText(task, doc ? { path: file } : args);
    checkOutput(read, ErrorType);
    return { result: doc ? { ...read, file } : read };
  }
  checkTargets(task, name, args);
  const presentation = {};
  const ctx = { ...task, presentation };
  // These two tools run exclusively in the existing Windows isolation broker.
  // The native setting can veto them even with an extended MCP authorization.
  if (scripts.has(name)) ctx.agentConfig = task.settings;
  const stage = edits.has(name);
  const draftFields = ['changesetBuffer', 'reads', 'fileReads', 'fileObservations', 'readEvidence', 'workspaceReadVersions'];
  if (stage) {
    // A failed preflight or cross-file conflict must not leave a partial draft
    // or new read permissions behind in the live session.
    for (const key of draftFields) ctx[key] = structuredClone(task[key]);
  }
  const out = graphs.has(name) || name === 'run_parallel_edits'
    ? await runMcpCollaboration(task, ctx, name, args, grant)
    : await executeTool(name, args, ctx);
  checkOutput(out, ErrorType);
  signal.throwIfAborted();
  if (name === 'save_project_memory') {
    grant.notify(project);
    task.updateContext();
  } else task.mcpAccess();
  if (stage) {
    if (out.scope !== 'workspace') verifyMcpFiles(project, ctx.changesetBuffer, { extended: true });
    for (const key of draftFields) task[key] = ctx[key];
    if (out.changed && out.scope !== 'workspace') invalidateDraft(task);
  }
  if (name === 'read_workspace') rememberWorkspaceReads(task, presentation.workspaceReadVersions);
  if (out.scope === 'workspace' || name === 'run_in_workspace') expireWorkspaceReads(task);
  if (out.scope === 'workspace' || name === 'run_in_workspace' || name === 'run_parallel_edits') grant.notify(project);
  if (name.startsWith('install_')) {
    invalidateDraft(task);
    if (name === 'install_tex_packages') task.installed.push(...(out.installed ?? []));
  }
  const { images, ...result } = typeof out === 'string' ? { text: out } : out;
  if (stage && out.path && out.scope === 'project') {
    const item = task.changesetBuffer.find(item => item.path === out.path);
    if (item?.after != null && item.encoding !== 'base64') result.version = fileHash(item.after);
    result.pendingFiles = task.changesetBuffer.length;
  }
  return { result, ...(images && { images }) };
}
