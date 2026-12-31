import { projectTools } from '../../mcp/corelatex-mcp.mjs';
import { checkCompilationFreshness } from './agent/tools.js';
import { reviewIsCurrent } from './agent/reviewDraft.js';
import { maintenanceStatus } from './maintenance.js';
import { McpError } from './desktopMcpError.js';
import { exportDesktopProject } from './desktopMcpExports.js';
import { createProject, renameProject, changeProjectState } from './projectManagement.js';

const discovery = new Set(['list_projects', 'get_project']);
const projectChanges = new Set(['create_project', 'rename_project', 'archive_project', 'unarchive_project',
  'delete_project', 'restore_project']);
const viewOf = p => p.deleted ? 'trash' : p.archived ? 'archived' : 'active';
const summary = (p, tabs) => ({
  projectId: p.public_id, name: p.name, updatedAt: p.updated_at, archived: !!p.archived, deleted: !!p.deleted,
  ...tabState(p.public_id, tabs),
});
const describe = (p, tabs) => ({
  ...summary(p, tabs), mainFile: p.main_file, compileEngine: p.compile_engine,
  texVersion: p.tex_version, createdAt: p.created_at,
});

export function allowedProjectTools({ scope, manageProjects, intent }) {
  return projectTools.filter(tool => discovery.has(tool) || (manageProjects &&
    (!projectChanges.has(tool) || (intent === 'repair' && (scope === 'follow' || tool !== 'create_project')))));
}

const named = args => args.projectId !== undefined || args.projectName !== undefined;
const tabState = (projectId, tabs) => ({ open: tabs.open.has(projectId), active: tabs.active === projectId });
const noActive = () => new McpError('NO_ACTIVE_PROJECT',
  '当前没有选中的项目。请用 list_projects 查找目标，确认后用 projectId 开始任务。');

// One catalogue for discovery, explicit selection and tab actions. A grant for
// open tabs must not even disclose whether a closed project matches a query.
export function desktopMcpProjects({ db, user, workspace, editor, activity }) {
  const visible = db.prepare(`SELECT id, public_id, name, main_file, updated_at, created_at,
      compile_engine, tex_version, archived, deleted FROM projects
    WHERE owner_id=@owner AND (@includeInactive OR (deleted=0 AND archived=0))
      AND (@ids IS NULL OR public_id IN (SELECT value FROM json_each(@ids)))
      AND (@id IS NULL OR public_id=@id) AND (@name IS NULL OR name=@name)
    ORDER BY updated_at DESC, id DESC`);
  let tabChange = null;

  function checkIdle(project) {
    const { runs, compiles } = maintenanceStatus(db);
    if (activity.list(project.id).length || [...runs, ...compiles].some(row => row.project_id === project.id))
      throw new McpError('PROJECT_BUSY', '项目正在编译或有进行中的智能体任务，请等操作结束后再试。');
  }

  function bind(grant, fixed) {
    function catalogue(tabs, { projectId, projectName } = {}, includeInactive = false) {
      grant.assertActive();
      const ids = fixed ? [fixed.public_id] : grant.manageProjects ? null : [...tabs.open];
      return visible.all({ owner: user.id, ids: ids && JSON.stringify(ids), id: projectId ?? null, name: projectName ?? null,
        includeInactive: Number(grant.manageProjects && includeInactive) });
    }
    function list({ query = '', offset = 0, limit = 30, view = 'active' }, intent) {
      const tabs = workspace.snapshot();
      const filter = query.trim().toLowerCase();
      const matches = catalogue(tabs, {}, view !== 'active').filter(p =>
        (view === 'all' || viewOf(p) === view) && (!filter || p.name.toLowerCase().includes(filter)));
      const projects = matches.slice(offset, offset + limit).map(p => summary(p, tabs));
      const next = offset + projects.length;
      return { scope: grant.scope, manageProjects: grant.manageProjects, extended: grant.extended,
        mode: grant.mode, tools: allowedProjectTools({ scope: grant.scope, manageProjects: grant.manageProjects, intent }),
        workspaceReady: tabs.ready, projects, total: matches.length, nextOffset: next < matches.length ? next : null };
    }

    function resolve(args, tabs, includeInactive = false) {
      if (fixed) {
        const live = grant.current(fixed, { includeInactive });
        if ((args.projectId !== undefined && args.projectId !== live.public_id) ||
            (args.projectName !== undefined && args.projectName !== live.name))
          throw new McpError('PROJECT_SCOPE', '此配置只能操作已单独授权的项目。');
        return live;
      }
      if (!named(args)) {
        if (!tabs.active) throw noActive();
        return grant.current({ public_id: tabs.active }, { includeInactive });
      }
      if (!tabs.ready && !grant.manageProjects) throw noActive();
      const matches = catalogue(tabs, args, includeInactive);
      if (!matches.length) {
        if (!grant.manageProjects) throw new McpError('PROJECT_NOT_OPEN',
          '已打开的标签中没有此项目。请核对 list_projects，访问未打开的项目需要「项目管理」授权。');
        throw new McpError('PROJECT_NOT_FOUND', '未找到可用的项目。请用 list_projects 核对完整名称或 projectId。');
      }
      if (matches.length !== 1) throw new McpError('AMBIGUOUS_PROJECT',
        '存在同名项目。请用 list_projects 核对目标，再指定唯一的 projectId。');
      return grant.current(matches[0], { includeInactive });
    }

    async function changeTab(action, project, signal) {
      const projectId = project.public_id;
      const satisfied = tabs => tabs.ready && (action === 'open' ? tabs.active === projectId : !tabs.open.has(projectId));
      if (tabChange) throw new McpError('PROJECT_BUSY', '桌面版正在切换标签，请稍后再核对项目列表。');
      const tabs = workspace.snapshot();
      if (satisfied(tabs)) return { projectId, name: project.name, ...tabState(projectId, tabs), changed: false };
      if (action === 'close') checkIdle(project);
      tabChange = { action, projectId };
      try {
        await editor.changeTab(projectId, action, signal);
        signal.throwIfAborted();
        const live = grant.current(project, { includeInactive: action === 'close' });
        const current = workspace.snapshot();
        if (!satisfied(current)) throw new McpError('WORKSPACE_CHANGED', '桌面版未确认目标标签状态，请用 list_projects 重新核对。');
        return { projectId, name: live.name, ...tabState(projectId, current), changed: true };
      } finally { tabChange = null; }
    }

    async function changeProject(tool, args, signal) {
      if (tool === 'create_project') return createProject(user, args.name);
      if (!named(args)) throw new McpError('PROJECT_REQUIRED', '请指定目标项目的 projectId 或完整名称。');
      const tabs = workspace.snapshot();
      const project = resolve(args, tabs, true);
      checkIdle(project);
      if (tabChange?.projectId === project.public_id)
        throw new McpError('PROJECT_BUSY', '正在操作这个项目的标签，请稍后重试。');
      if (tool === 'rename_project') return renameProject(user, project.public_id, args.newName);
      const state = viewOf(project);
      const transitions = {
        active: { archive_project: 'archive', delete_project: 'delete' },
        archived: { unarchive_project: 'unarchive', delete_project: 'delete' },
        trash: { restore_project: 'restore' },
      };
      const action = transitions[state][tool];
      if (!action) throw new McpError('PROJECT_STATE', '项目当前状态不支持此操作，请用 get_project 核对。');
      // Close the actual tab before making a project inaccessible. Never
      // cancel work on the author's behalf or operate on a replacement tab.
      if (tabs.open.has(project.public_id)) {
        await changeTab('close', project, signal);
        signal.throwIfAborted();
        const live = resolve(args, workspace.snapshot(), true);
        if (live.id !== project.id || state !== viewOf(live) || live.name !== project.name)
          throw new McpError('WORKSPACE_CHANGED', '项目在关闭期间发生变化，请重新核对。');
        checkIdle(live);
      } else if (!tabs.ready && state !== 'trash') {
        throw new McpError('WORKSPACE_UNAVAILABLE', '无法确认是否有未保存的编辑，请等待桌面版就绪。');
      }
      return changeProjectState(user, project.public_id, action);
    }

    grant.select = async (args, signal) => {
      const tabs = workspace.snapshot();
      const project = resolve(args, tabs);
      if (tabChange?.action === 'close' && tabChange.projectId === project.public_id)
        throw new McpError('PROJECT_BUSY', '此项目正在关闭，请稍后再试。');
      // Selecting a named, already-open background tab preserves the author's
      // focus. An explicit open_project always brings that tab to the front.
      if (grant.manageProjects && named(args) && !tabs.open.has(project.public_id)) {
        await changeTab('open', project, signal);
        return grant.current(project);
      }
      return project;
    };

    grant.runProjectTool = async (tool, args, task, signal) => {
      grant.assertActive();
      const { manageProjects, scope } = grant;
      const intent = task?.intent ?? grant.mode;
      if (!allowedProjectTools({ scope, manageProjects, intent }).includes(tool)) {
        if (!manageProjects) throw new McpError('PROJECT_MANAGEMENT_REQUIRED',
          '请在桌面版 MCP 授权中勾选「项目管理」并更新授权。原授权范围保持不变。');
        if (tool === 'create_project' && fixed) throw new McpError('PROJECT_SCOPE', '单项目配置不能新建其他项目。');
        throw new McpError('READ_ONLY', '修改项目需要「修复」授权，且不能在只读任务中执行。');
      }
      if (tool === 'list_projects') return list(args, intent);
      if (tool === 'get_project') {
        const tabs = workspace.snapshot();
        return describe(resolve(args, tabs, true), tabs);
      }
      if (projectChanges.has(tool)) {
        const project = await changeProject(tool, args, signal);
        editor.projectsChanged(project);
        return describe(project, workspace.snapshot());
      }
      if (tool === 'open_project' || tool === 'close_project') {
        if (!fixed && !named(args))
          throw new McpError('PROJECT_REQUIRED', '请指定 projectId 或完整项目名。可先用 list_projects 获取标签状态。');
        const closing = tool === 'close_project';
        return changeTab(closing ? 'close' : 'open', resolve(args, workspace.snapshot(), closing), signal);
      }
      if (tool !== 'export_project' && tool !== 'download_pdf') throw new McpError('UNKNOWN_TOOL', '未开放该操作。');
      if (args.includeWorkspace && !grant.extended)
        throw new McpError('EXTENDED_REQUIRED', '导出工作区需要「完整工具」授权。');
      // A task's default export target stays pinned even after switching tabs.
      const project = task && !named(args) ? grant.current(task.project) : resolve(args, workspace.snapshot(), true);
      if (project.deleted) throw new McpError('PROJECT_STATE', '请先从回收站恢复项目，再下载文件。');
      const preview = args.source === 'preview';
      if (preview && task && project.id !== task.project.id)
        throw new McpError('TASK_PROJECT_MISMATCH', '预览 PDF 只属于当前任务锁定的项目。');
      if (preview && !task?.compile?.ok)
        throw new McpError('COMPILE_REQUIRED', '请在目标任务中先成功调用 compile_and_preview，再下载预览 PDF。');
      const verify = async () => {
        if (preview && (await checkCompilationFreshness(task) !== 'current' || !reviewIsCurrent(task.db, project, task.reviewBase)))
          throw new McpError('COMPILE_STALE', '草稿或编译输入已变化，请重新试编译后再下载。');
        signal.throwIfAborted();
        if (preview) task.mcpAccess();
        else if (grant.current(project, { includeInactive: true }).deleted)
          throw new McpError('PROJECT_STATE', '项目已移入回收站，导出已取消。');
      };
      const result = await exportDesktopProject(project, {
        kind: tool === 'export_project' ? 'zip' : 'pdf', includeWorkspace: args.includeWorkspace,
        previewPath: preview ? task.compile.pdf : undefined, signal: preview ? task.signal : signal, verify,
      });
      return { projectId: project.public_id, name: project.name, ...result };
    };
  }
  return { bind };
}
