import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { projectTools, validateToolArguments } from '../../mcp/corelatex-mcp.mjs';
import { McpError } from './desktopMcpError.js';
import { DATA_DIR, projectDir } from '../config.js';
import { flushProjectRooms } from '../collab.js';
import { getDb } from '../db.js';
import { HttpError, isTextFile } from '../util.js';
import { MAX_BYTES, readSource, sourceTarget } from './externalFiles.js';
import { letterScopeError, manuscriptScopeError } from './agent/manuscriptScope.js';
import { isReviewAssetPath } from './agent/fileReview.js';
import { advanceRead, fileHash, readCovers, rememberRead } from './agent/fileState.js';
import { replaceUniqueText } from './agent/editTools.js';
import { createCompilationCache, checkCompilationFreshness, executeTool, matchDesktopCompileInput } from './agent/tools.js';
import { mcpProposalStatus, submitMcpProposal, verifyMcpFiles } from './desktopMcpProposals.js';
import { createAssetImporter } from './desktopMcpAssets.js';
import { inspectFile, listDirectory } from './desktopMcpFileInfo.js';
import { memoryContextVersion, projectContext, taskContext } from './desktopMcpContext.js';
import { authorizeTool, invalidateDraft, permissions, runDesktopTool, taskState } from './desktopMcpTools.js';
import { desktopCapabilities, desktopPaths } from './desktopToolchain.js';
import { texYear, systemYear, managedBin, checkedDirectory } from './desktopTexCatalog.js';
import { installPackages, packageStatus } from './desktopTexManage.js';
import { compileProject } from './compile.js';

export { McpError };
function check(ok, code, message) { if (!ok) throw new McpError(code, message); }
const validString = s => typeof s === 'string' && s.isWellFormed() && !s.includes('\0');
const sameKey = (a, b) => a.toLowerCase() === b.toLowerCase();
const previewRoot = path.join(DATA_DIR, 'mcp-previews');
const previewPath = id => path.join(previewRoot, id + '.pdf');
const texVersion = p => p.tex_version === systemYear ? 'system' : p.tex_version;

export function mcpPreview(projectId, id) {
  const row = getDb().prepare("SELECT m.task_id FROM desktop_mcp_proposals m JOIN changesets c ON m.changeset_id=c.id WHERE c.project_id=? AND c.id=? AND c.status='pending'").get(projectId, id);
  if (!row || !/^[0-9a-f-]{36}$/.test(row.task_id) || !fs.existsSync(previewPath(row.task_id)))
    throw new HttpError(404, '这份提案没有可用的草稿 PDF。');
  checkedDirectory(previewRoot);
  if (!fs.lstatSync(previewPath(row.task_id)).isFile()) throw new HttpError(404, '无效的预览文件。');
  return previewPath(row.task_id);
}
export function pruneMcpPreviews() {
  if (!fs.existsSync(previewRoot) || !fs.lstatSync(previewRoot).isDirectory()) return;
  const keep = getDb().prepare("SELECT 1 FROM desktop_mcp_proposals m JOIN changesets c ON m.changeset_id=c.id WHERE m.task_id=? AND c.status='pending'");
  for (const file of fs.readdirSync(previewRoot)) {
    if (/^[0-9a-f-]{36}\.pdf$/.test(file) && !keep.get(file.slice(0,-4))) {
      try { fs.unlinkSync(path.join(previewRoot, file)); } catch { /* Retry on next cleanup. */ }
    }
  }
}

function validatePath(rel) {
  check(validString(rel) && rel.length > 0 && !/[\\:*?"<>|\x00-\x1f]/.test(rel) &&
    rel.split('/').every(part => part && !part.startsWith('.') && !/[. ]$/.test(part) &&
      part.toLowerCase() !== '_workspace' && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)),
    'INVALID_PATH', '仅支持项目内可见文件的规范相对路径。');
}
function visibleFiles(task) {
  const files = [], staged = new Set(task.changesetBuffer.filter(f => f.after !== null).map(f => f.path));
  const deleted = new Set(task.changesetBuffer.filter(f => f.after === null).map(f => f.path));
  function walk(dir, rel) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name.toLowerCase() === '_workspace' || item.isSymbolicLink()) continue;
      const name = rel + item.name;
      if (item.isDirectory()) walk(path.join(dir, item.name), name + '/');
      else if (item.isFile() && !deleted.has(name)) {
        check(files.length < 5000, 'LIMIT', '文件数量过多，请通过已知路径读取。');
        files.push({ path: name, staged: staged.delete(name) });
      }
    }
  }
  walk(task.projectDir, '');
  for (const name of staged) files.push({ path: name, staged: true });
  return files;
}
function source(task, rel) {
  validatePath(rel);
  const project = readSource(task.projectDir, rel);
  const draft = task.changesetBuffer.find(f => sameKey(f.path, rel));
  check(!draft || (draft.path === rel && draft.before === project), 'BASE_CHANGED', '文件在暂存后发生变化。请重新连接并核对原稿。');
  const effective = draft ? draft.after : project;
  return { rel, project, projectHash: fileHash(project), effective, draft };
}
function readFile(task, { path: rel, startLine = 1, endLine }) {
  flushProjectRooms(task.project.id, { strict: true });
  const state = source(task, rel), content = state.effective;
  check(content !== null, 'NOT_FOUND', '项目文件不存在。');
  const lines = content.split(/\n|\r(?!\n)/);
  const last = endLine ?? lines.length;
  check(Number.isSafeInteger(startLine) && Number.isSafeInteger(last) && startLine > 0 &&
    startLine <= lines.length && last >= startLine, 'INVALID_RANGE', '请使用从 1 开始的有效行号。');
  const from = startLine === 1 ? 0 : lines.slice(0, startLine - 1).join('\n').length + 1;
  const to = last >= lines.length ? content.length : lines.slice(0, last).join('\n').length;
  // Like the native read_file, include the line delimiter in coverage so
  // two adjacent pages can satisfy a replacement across their boundary.
  rememberRead(task, state, 'effective', from, Math.min(content.length, to + 1));
  return { path: rel, version: fileHash(content), content: content.slice(from, to), startLine,
    endLine: Math.min(last, lines.length), totalLines: lines.length, staged: !!state.draft };
}
function editFile(task, { path: rel, version, search, replace }, selectedOffset) {
  flushProjectRooms(task.project.id, { strict: true });
  const state = source(task, rel), text = state.effective;
  check(state.draft?.after !== null && state.draft?.encoding !== 'base64', 'INVALID_EDIT', '删除或附件提案不能按文本编辑。');
  const selected = selectedOffset !== undefined;
  check((selected ? isTextFile(rel) && !isReviewAssetPath(rel) : /\.(tex|bib)$/i.test(rel)) &&
    validString(search) && validString(replace), 'INVALID_EDIT', '请使用可编辑的 UTF-8 源文件。');
  const creating = text === null;
  check(creating ? version === 'new' && !search && replace.length > 0 && task.fileReads?.size :
    !!search && version === fileHash(text), 'STALE_VERSION', '请先读取当前稿件，使用最新版本和准确的原文。');
  const blocked = letterScopeError(text) || manuscriptScopeError('edit_file', { path: rel, replace }, task);
  if (blocked) throw new McpError(blocked.code, blocked.error);
  if (selected) check(!creating && text.startsWith(search, selectedOffset), 'SELECTION_STALE', '选中文字已发生变化，请重新获取选区。');
  const { offset: pos, after } = creating ? { offset: 0, after: replace }
    : selected ? { offset: selectedOffset, after: text.slice(0, selectedOffset) + replace + text.slice(selectedOffset + search.length) }
    : replaceUniqueText(text, search, replace);
  check(after !== undefined, 'NOT_UNIQUE', '替换的原文必须唯一匹配。');
  check(creating || readCovers(task, rel, text, { start: pos, end: pos + search.length }),
    'READ_REQUIRED', '请先读取拟修改的全部行。');
  const outside = manuscriptScopeError('write_file', { path: rel, content: after }, task);
  if (outside) throw new McpError(outside.code, outside.error);
  check(after !== text && after.trim(), 'EMPTY_EDIT', '不支持空修改或清空文件。');
  const files = task.changesetBuffer.filter(f => f !== state.draft);
  if (after !== state.project) files.push({ path: rel, before: state.project, after });
  if (task.extended) verifyMcpFiles(task.project, files, { extended: true });
  else check(Buffer.byteLength(after) <= MAX_BYTES && files.length <= 20 && ['before', 'after'].every(key =>
    files.reduce((sum, file) => sum + Buffer.byteLength(file[key] ?? ''), 0) <= 2 * MAX_BYTES),
    'LIMIT', '单文件最多 1 MiB，每次任务最多 20 个文件，原稿和新稿各不超过 2 MiB。');
  if (creating) rememberRead(task, { ...state, effective: after }, 'effective', 0, after.length);
  else advanceRead(task, rel, text, after, pos, search.length, replace.length);
  task.changesetBuffer = files;
  task.reads.set(rel, fileHash(after));
  task.readEvidence.delete(rel);
  invalidateDraft(task);
  return { path: rel, version: fileHash(after), pendingFiles: files.length, nextAction: 'compile_and_preview',
    scope: 'project', applied: false, changed: true, staged: after !== state.project };
}

function verifySources(task) {
  if (task.extended) verifyMcpFiles(task.project, task.changesetBuffer, { extended: true });
  else for (const file of task.changesetBuffer) source(task, file.path);
  validatePath(task.project.main_file);
}
export function missingTexFiles(errors) {
  const missing = new Set();
  for (const { message } of errors) {
    const match = /^(?:LaTeX Error:\s*)?File\s+[\x60'"]([a-z0-9][a-z0-9+_.-]*\.(?:sty|cls|bst))['"]\s+not found\b/i.exec(message);
    if (match) missing.add(match[1]);
  }
  return [...missing];
}
const safeDiagnostic = value => String(value || '').replace(/[a-z]:[\\/][^\r\n]*/gi, '[本机路径]').slice(0, 1500);
const diagnostics = values => (values || []).slice(0, 80).map(({ file, line, message }) => ({
  file: safeDiagnostic(file), line, message: safeDiagnostic(message),
}));

async function compile(task, { pages, dpi, pagesPerSheet, overviewFrom } = {}) {
  if (task.extended && (pages === 'overview' || (!pages && (pagesPerSheet || overviewFrom)))) pages = 'all';
  check((pages === undefined || (task.extended && pages === 'all') || (typeof pages === 'string' && pages.length <= 200 && /^[1-9]\d*(?:-[1-9]\d*)?(?:,[1-9]\d*(?:-[1-9]\d*)?)*$/.test(pages))) &&
    (dpi === undefined || (Number.isInteger(dpi) && dpi >= 50 && dpi <= 150)), 'INVALID_PAGES', '请检查页码和 DPI。');
  verifySources(task);
  task.resolved.clear();
  task.compile = null;
  const presentation = {};
  const out = await executeTool('compile_and_preview', { pages, dpi, pagesPerSheet, overviewFrom }, { ...task, presentation });
  task.mcpAccess();
  const meta = presentation.compile || {};
  const proof = presentation.compileEvidence || out.compileEvidence || {};
  const errors = diagnostics(meta.errors);
  const missingFiles = missingTexFiles(errors);
  const ok = proof.status === 'succeeded' && proof.inputsCurrent === true && !!presentation.mcpPdfPath && fs.existsSync(presentation.mcpPdfPath);
  task.compile = { ok, inputKey: proof.inputKey, missingFiles, pdf: presentation.mcpPdfPath };
  return {
    result: {
      status: ok ? 'succeeded' : proof.inputsCurrent === false ? 'stale' :
        proof.status === 'succeeded' ? 'unverifiable' : proof.status || 'failed',
      attempted: proof.attempted === true, engine: meta.engine, durationMs: meta.durationMs, reused: !!meta.reused,
      errors, warnings: diagnostics(meta.warnings), missingFiles, pages: meta.pages || [], totalPages: meta.totalPages,
      overview: proof.overview, columnGaps: meta.columnGaps, droppedPages: meta.droppedPages,
      message: ok ? '草稿已编译。' : safeDiagnostic(out.error || proof.message || '无法确认编译输入。'),
      previewError: ok && out.error ? safeDiagnostic(out.error) : undefined,
      nextAction: ok ? (proof.overview?.nextPage ? 'compile_and_preview' : 'finish_task') : missingFiles.length ? 'search_tex_packages' :
        proof.status === 'succeeded' ? 'get_task_context' : 'read_file',
    },
    images: ok ? out.images : undefined,
  };
}

async function matchingFailure(task) {
  check(task.compile && !task.compile.ok && task.compile.missingFiles.length, 'NO_MISSING_PACKAGE', '请先取得当前稿件的缺包诊断。');
  const current = await matchDesktopCompileInput(task, task.compile.inputKey);
  task.mcpAccess();
  check(current, 'COMPILE_STALE', '稿件或运行环境已变化，请重新编译。');
  return current;
}

// Package names come from the managed index, not the model or arbitrary log
// prose. Require an actual TeX dependency reference as well as a diagnostic.
function hasReference(task, filename) {
  const base = filename.replace(/\.[^.]+$/, '');
  const command = filename.endsWith('.cls') ? 'documentclass|LoadClass' :
    filename.endsWith('.bst') ? 'bibliographystyle' : 'usepackage|RequirePackage';
  const re = new RegExp('\\\\(?:' + command + ')\\s*(?:\\[[^\\]]*\\]\\s*)?\\{([^}]+)\\}', 'g');
  let bytes = 0;
  for (const { path: rel } of visibleFiles(task)) {
    if (!/\.(?:tex|sty|cls|ltx)$/i.test(rel)) continue;
    const text = source(task, rel).effective;
    if (!text) continue;
    if ((bytes += Buffer.byteLength(text)) > 16 * MAX_BYTES) break;
    for (const match of text.replace(/%.*/g, '').matchAll(re))
      if (match[1].split(',').some(n => n.trim() === base || n.trim() === filename)) return true;
  }
  return false;
}
async function search(task, query) {
  await matchingFailure(task);
  check(task.compile.missingFiles.includes(query) && hasReference(task, query), 'NOT_A_DEPENDENCY', '缺包信息必须与当前源码和编译诊断一致。');
  const { year, matches } = await packageStatus(texVersion(task.project), query);
  await matchingFailure(task);
  const exact = matches.filter(m => m.providesFile);
  const pkg = exact.length === 1 && exact[0].installable && !exact[0].installed ? exact[0] : null;
  if (pkg) task.resolved.set(pkg.name, query);
  return { year, query, matches: exact, packages: pkg ? [pkg.name] : [],
    nextAction: pkg && task.intent === 'repair' ? 'install_tex_packages' : 'read_file' };
}

async function install(task, packages) {
  const stillCurrent = await matchingFailure(task);
  check(Array.isArray(packages) && packages.length > 0 && packages.length <= 30 &&
    packages.every(name => task.resolved.has(name)), 'UNVERIFIED_PACKAGE', '只能安装刚刚按编译诊断核实的缺失宏包。');
  const result = await installPackages(texVersion(task.project), packages, {
    signal: task.signal,
    beforeInstall() {
      task.mcpAccess();
      check(stillCurrent(), 'COMPILE_STALE', '编译输入已变化，安装已取消。');
    },
  });
  task.installed.push(...result.installed);
  task.compilationCache.invalidate();
  const reply = await compile(task);
  return { ...reply, result: { ...reply.result, installed: result.installed, year: texYear(task.project.tex_version) } };
}

export function createMcpTaskSession(grant, connectionSignal) {
  const { user, grantId } = grant;
  const assets = createAssetImporter(McpError);
  let task, selection;
  function endTask(result) {
    selection = null;
    assets.reset();
    if (!task || task.finished) return;
    const { project, taskId, installed, signal } = task;
    const finished = { taskId, installed, ...result };
    task.activity?.end(finished);
    grant.locks.delete(taskId);
    void task.compilationCache.cleanup();
    // An idle pipe needs only the receipt for retries and status requests.
    // Release the draft, read buffers, collaboration state and author answers.
    task = { project, taskId, finished, signal };
    return finished;
  }
  const access = () => {
    task.signal.throwIfAborted();
    const project = grant.current(task.project);
    check(task.contextVersion === projectContext(project, task).contextVersion, 'CONTEXT_REQUIRED',
      '项目设置、记忆或风格有更新。请重新调用 get_task_context。');
    return project;
  };
  async function editorContext(options, edit) {
    const previous = selection;
    selection = null;
    const stale = () => new McpError('SELECTION_STALE', '选区或文件已变化，请重新获取并核对选中的原文。');
    if (edit && (!previous || previous.id !== edit.selectionId)) throw stale();
    check(grant.readEditor, 'EDITOR_UNAVAILABLE', '请先打开当前项目的源码编辑器。');
    const { context: snapshot, editor } = await grant.readEditor(task.project, options, task.signal);
    access();
    const { activeFile: rel, documentHash, selection: range } = snapshot;
    const staged = task.changesetBuffer.some(file => sameKey(file.path, rel));
    const result = { ...snapshot, staged, source: 'editor' };
    // Only a delivered, complete single selection can authorize an exact
    // positional edit. Never treat its hash as evidence of a whole-file read.
    let state;
    if (!staged && !snapshot.unsaved && snapshot.selectionCount === 1 && range?.text && !range.truncated &&
        documentHash && isTextFile(rel) && !isReviewAssetPath(rel) && snapshot.documentLength <= MAX_BYTES) {
      const { stat } = sourceTarget(task.projectDir, rel);
      if (stat && stat.size <= MAX_BYTES) state = source(task, rel);
    }
    const matches = state?.effective != null && state.projectHash === documentHash &&
      state.effective.length === snapshot.documentLength && state.effective.slice(range.from, range.to) === range.text;
    if (edit) {
      if (!matches || editor !== previous.editor || rel !== previous.path || documentHash !== previous.version ||
          range.from !== previous.from || range.to !== previous.to) throw stale();
      return editFile(task, { path: rel, version: documentHash, search: range.text, replace: edit.replace }, range.from);
    }
    if (matches) {
      rememberRead(task, state, 'effective', range.from, range.to);
      task.evidence.readPaths.add(rel);
      if (task.intent === 'repair') {
        selection = { id: randomUUID(), editor, path: rel, version: documentHash, from: range.from, to: range.to };
        result.selectionId = selection.id;
      }
    }
    return result;
  }
  const updateVersion = version => {
    if (task.contextVersion && task.contextVersion !== version) {
      invalidateDraft(task);
      task.graph = null;
    }
    task.contextVersion = version;
  };
  const refresh = project => {
    const { config, settingsVersion, ...next } = projectContext(project, task);
    updateVersion(next.contextVersion);
    task.project = project;
    task.settings = config;
    task.settingsVersion = settingsVersion;
    task.agentConfig = { ...config, confirmBeforeApply: true };
    task.permissions = permissions(task, config);
    task.skills = next.skills;
    grant.locks.set(task.taskId, project.name);
    return next;
  };
  const details = (project, cursor) => {
    // Reading an older page must never acknowledge a context change. Only
    // a fresh overview delivers the new rules and permissions to the caller.
    const snapshot = cursor ? projectContext(project, task) : refresh(project);
    const result = taskContext(task, snapshot, { cursor, scope: grant.scope,
      currentFile: task.extended && !cursor ? grant.currentFile?.(project) ?? null : null });
    check(result && snapshot.contextVersion === task.contextVersion, 'CONTEXT_REQUIRED',
      '任务上下文或作者答复已更新。请不传参数调用 get_task_context，按新游标续读。');
    return result;
  };
  const status = (project, taskId) => {
    const proposal = mcpProposalStatus({ project, grantId, taskId });
    if (proposal) return { ...(taskId === task?.taskId && task.finished), taskId,
      state: proposal.status === 'pending' ? 'review_ready' : proposal.status, proposal };
    check(taskId === task?.taskId, 'NOT_FOUND', '本连接没有此任务。');
    return task.finished || { taskId, state: 'working', files: task.changesetBuffer.map(f => f.path), installed: task.installed };
  };
  async function finish(summary) {
    check(validString(summary) && summary.trim() && summary.length <= 8000, 'SUMMARY_REQUIRED', '请填写任务摘要。');
    const files = task.changesetBuffer;
    let result = { state: 'completed', summary };
    if (files.length) {
      check(task.compile?.ok && await checkCompilationFreshness(task) === 'current',
        'COMPILE_REQUIRED', '请先编译并验证最新草稿，输入过期或编译失败时不能提交审核。');
      const project = access();
      verifySources(task);
      fs.mkdirSync(previewRoot, { recursive: true });
      checkedDirectory(previewRoot);
      const dest = previewPath(task.taskId);
      fs.copyFileSync(task.compile.pdf, dest, fs.constants.COPYFILE_EXCL);
      try {
        const proposal = submitMcpProposal({ project, user, grantId, taskId: task.taskId, files, extended: task.extended });
        result = { ...result, state: 'review_ready', proposal };
        grant.notify(project);
      } catch (err) { fs.rmSync(dest, { force: true }); throw err; }
    } else if (task.intent === 'repair' && task.installed.length) {
      check(task.compile?.ok && await checkCompilationFreshness(task) === 'current', 'COMPILE_REQUIRED', '请先解决当前编译错误。');
      const project = access();
      const output = await compileProject({ project, user, signal: task.signal, beforeCompile: access });
      task.signal.throwIfAborted();
      check(output.status === 'success', 'BUILD_FAILED', '正式编译未通过，请检查最新诊断。');
      result.formalBuild = true;
      grant.notify(project);
    } else if (task.compile) {
      result.compiled = task.compile.ok;
      if (!task.compile.ok) result.state = 'diagnosed';
    }
    return endTask(result);
  }
  async function dispatch(tool, args, project) {
    const native = () => runDesktopTool(task, tool, args, grant, McpError);
    switch (tool) {
      case 'import_asset': return { result: assets.start(task, args) };
      case 'import_asset_chunk': {
        const result = assets.append(task, args);
        if (result.changed) invalidateDraft(task);
        return { result };
      }
      case 'get_editor_context': return { result: await editorContext(args) };
      case 'edit_selection': return { result: await editorContext({ includeSelection: true, maxChars: 65536 }, args) };
      case 'inspect_file': {
        const result = await inspectFile(task, args, McpError);
        access();
        return { result };
      }
      case 'list_files': return { result: Object.keys(args).length
        ? listDirectory(task, args, McpError) : { files: visibleFiles(task) } };
      case 'read_file': return task.extended ? native() : { result: readFile(task, args) };
      case 'edit_draft': return { result: editFile(task, args) };
      case 'inspect_runtime_resources': {
        if (task.extended) return native();
        const version = texVersion(project);
        const available = desktopCapabilities(version === 'system' ? desktopPaths() : { ...desktopPaths(), tex: managedBin(version) });
        return { result: { ...available, engine: project.compile_engine, texLive: texYear(version),
          installed: available.engines.includes(project.compile_engine) } };
      }
      case 'compile_and_preview': return compile(task, args);
      case 'search_tex_packages':
        if (task.extended && (args.version || !task.compile?.missingFiles.includes(args.query))) return native();
        return { result: await search(task, args.query) };
      case 'install_tex_packages':
        if (task.extended && (args.version || !task.compile?.missingFiles.length)) return native();
        return install(task, args.packages);
      case 'finish_task': return { result: await finish(args.summary) };
      default: return native();
    }
  }
  return {
    dispose: () => endTask({ state: 'disconnected' }),
    async call(tool, args, { contextPaging = false } = {}) {
      connectionSignal.throwIfAborted();
      // Chunks are consecutive within one serialized, authenticated pipe.
      // A new operation, even one that fails, supersedes a partial import.
      if (tool !== 'import_asset_chunk') assets.reset();
      if (projectTools.includes(tool) || ['connect_task', 'task_status', 'discard_task', 'get_task_context'].includes(tool) ||
          (tool === 'finish_task' && task?.finished)) {
        const error = validateToolArguments(tool, args);
        check(!error, 'INVALID_ARGUMENTS', error);
      }
      // A project operation never creates, rebinds or finishes a writing task.
      if (projectTools.includes(tool)) {
        const active = task && !task.finished ? task : null;
        return { result: await grant.runProjectTool(tool, args, active, connectionSignal) };
      }
      if (tool === 'connect_task') {
        check(!task || task.finished, 'TASK_ACTIVE', '已有进行中的任务。请先不传参数调用 get_task_context 核对项目、目标和约束。继续原任务无需重新连接。');
        check(['repair','read'].includes(args.intent) && validString(args.goal) && args.goal.trim() && args.goal.length <= 8000,
          'INVALID_TASK', '请指定任务类型和目标。');
        check(args.intent === 'read' || grant.mode === 'repair', 'READ_ONLY', '此配置只允许读取和诊断。');
        const project = await grant.select(args, connectionSignal);
        connectionSignal.throwIfAborted();
        // Cancelling one task must not revoke its grant, close the pipe or
        // abort a later task that reuses the same client connection.
        const controller = new AbortController();
        const signal = AbortSignal.any([connectionSignal, controller.signal]);
        task = { project, user, signal, projectDir: projectDir(project.id), taskId: randomUUID(), goal: args.goal,
          ...taskState(projectDir(project.id), args.goal), extended: grant.extended === true,
          manageProjects: !!grant.manageProjects, scope: grant.scope,
          contextPaging, updateContext: () => updateVersion(memoryContextVersion(task)),
          intent: args.intent, changesetBuffer: [], resolved: new Map(), installed: [], mcpAccess: access,
          agentConfig: { confirmBeforeApply: true }, compilationCache: createCompilationCache({ signal }) };
        try {
          const result = details(project);
          task.activity = grant.startActivity?.(task, () => {
            controller.abort(new McpError('TASK_CANCELLED', '作者已在桌面版停止此任务。'));
            endTask({ state: 'cancelled' });
          });
          return { result };
        } catch (error) { endTask({ state: 'disconnected' }); task = undefined; throw error; }
      }
      check(task, 'CONNECT_REQUIRED', '请先使用 connect_task。');
      // Even a removed or archived project must be releasable. Only dropping
      // the in-memory draft may proceed without re-opening its original target.
      if (tool === 'discard_task' && !task.finished) {
        return { result: endTask({ state: 'discarded' }) };
      }
      if (tool === 'task_status') return { result: status(grant.current(task.project), args.taskId ?? task.taskId) };
      task.signal.throwIfAborted();
      if (tool === 'finish_task' && task.finished) return { result: status(grant.current(task.project), task.taskId) };
      check(!task.finished, 'TASK_ENDED', '此任务已结束，请新建任务。');
      if (tool === 'get_task_context') return { result: details(grant.current(task.project), args.cursor) };
      const project = authorizeTool(task, tool === 'import_asset_chunk' ? 'import_asset' : tool, args, McpError);
      task.activity?.tool(tool, 'running', task.changesetBuffer.length);
      try {
        const reply = await dispatch(tool, args, project);
        task.signal.throwIfAborted();
        if (!task.finished) task.activity?.tool(tool, 'succeeded', task.changesetBuffer.length, reply.result);
        return reply;
      } catch (error) {
        task.signal.throwIfAborted();
        task.activity?.tool(tool, 'failed', task.changesetBuffer.length);
        throw error;
      }
    },
  };
}
