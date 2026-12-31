import { defineStore } from 'pinia';
import { api } from '../api.js';
import { useUiStore } from './ui.js';
import { collaboration, desktopFiles, pendingProjectEdits } from '#editor-files';
import { DESKTOP } from '../lib/platform.js';
import { editorRuntime } from '../lib/editorRuntime.js';
import { useProjectContext } from '../lib/projectContext.js';
import { computeInlineDiff } from '../lib/diffDecorations.js';
import { reviewDraftText } from '../lib/editableReview.js';
import { loadReviewDrafts, saveReviewDrafts, matchesReviewDraft, reviewEdits, remainingReviewDraft } from '../lib/reviewDrafts.js';
import {
  canReviewProposalInline, changesetFileApplied, fileReviewKind, groupPendingChangesetFiles, hasLiveReview,
  needsReviewCompile, pendingFileReview, pendingProposalText, requiresManualReview, reviewBatchKey,
} from '../lib/changesetUtils.js';
import { planReview, prepareReviewBatch, submitReviewBatch } from '../lib/reviewBatch.js';

const COMPILE_SETTINGS_TIMEOUT_MS = 30 * 1000;
const MAX_REVIEW_REBASE_SOURCE_CHARS = 1024 * 1024;
const treeControllers = new WeakMap();
const projectStartupTimers = new WeakMap();
const reviewRefreshes = new WeakMap();
const reviewMutations = new WeakMap();
const reviewNotifications = new WeakMap();
function notificationsFor(store) {
  let state = reviewNotifications.get(store);
  if (!state || state.projectId !== store.projectId || state.projectVersion !== store.projectVersion) {
    state = { projectId: store.projectId, projectVersion: store.projectVersion,
      ids: new Set(), proposals: new Map(), notifyProposals: false, pending: false };
    reviewNotifications.set(store, state);
  }
  return state;
}
const editorContexts = new WeakMap();
export function bindEditorContext(store, { runtime, projectId }) {
  editorContexts.get(store)?.unsubscribe?.();
  const unsubscribe = collaboration?.subscribeProjectPresence(projectId, (users) => { store.onlineUsers = users; });
  editorContexts.set(store, { runtime, unsubscribe });
}
export function releaseEditorContext(store) {
  editorContexts.get(store)?.unsubscribe?.();
  editorContexts.delete(store);
}
function snapshotHunks(base, current) {
  return computeInlineDiff(base, current, { mergeGap: 0 }).hunks.map(({ ranges, ...hunk }) => hunk);
}

function pendingReviewEdits(projectId, filePath, signal) {
  return pendingProjectEdits(projectId, signal, filePath)?.catch(error => {
    if (signal?.aborted || DESKTOP) throw error;
    throw new Error('文档修改尚未保存，连接恢复后可继续审阅。');
  });
}

// 协同 awareness 聚合 → 项目在线协作者列表（模块级一次性注册）
collaboration?.setPresenceListener((users) => {
  try {
    useEditorStore().onlineUsers = users;
  } catch { /* store 未就绪 */ }
});

/**
 * 编辑器页核心状态。所有编辑器子组件以此为数据契约。
 */
const editorOptions = {
  state: () => ({
    projectId: null,
    projectVersion: 0, // reset 后使旧项目的异步响应失效
    reviewRequest: 0,
    pendingRequest: 0,
    project: null,
    myRole: null,
    readOnly: false,
    tree: [],
    treeOpaqueEntryCount: 0,
    treeLoading: false,
    treeLoaded: false,
    treeError: '',
    treeRequest: 0,
    openFiles: [], // [path]
    activeFile: '',
    sidebar: 'tree', // 'tree' | 'search' | 'review' | 'agent' | null
    // 右侧共用面板的当前标签：'pdf' | 'info' | 'versions' | 'log' | null（null = 面板收起）
    rightTab: localStorage.getItem('corelatex.pdfVisible') === '0' ? null : 'pdf',
    // 审阅模式：编辑器只读，选中内容可添加批注；持久化记忆
    reviewMode: !DESKTOP && localStorage.getItem('corelatex.reviewMode') === '1',
    outline: [],
    cursorLine: 0,
    cursorCol: 0,
    // 编辑器当前选中片段（CodeEditor 同步写入），供智能体面板把选中内容附加为请求对象
    selection: null, // { file, from, to, startLine, endLine, text } | null
    viewMode: 'code', // 'code' | 'visual'
    // Code/Visual 切换时的文档进度锚点（0-1：代码侧=首个可见行占比，Visual 侧=内容高度占比）。
    // 一侧卸载时写入，另一侧挂载后消费，实现"翻到哪段就看到对应渲染部分"
    pendingViewAnchor: null,
    // 重进项目时待恢复的各文件阅读进度（localStorage 快照,EditorView 恢复 openFiles 后写入;
    // 每个路径被其首次激活消费一次后移除）。顶层字段保证 init() 的 $reset 自动清理
    restoredAnchors: {},
    // 编辑器字号（Code 视图像素值；Visual 视图按 /13 的比例同步缩放），Ctrl+滚轮调整，持久化记忆
    editorFontSize: Number(localStorage.getItem('corelatex.editorFontSize')) || 13,
    // 变更集审阅态：非 null 时编辑区显示该文件的行内 diff（替代弹窗）
    reviewBusy: false,
    reviewCompileRequested: false,
    reviewDrafts: new Map(),
    reviewDraftStorageError: false,
    diffReview: null, // { changesetIds, filePath, base, hunks, ... }
    compileSettingsSaving: false,
    pythonPackagesOpen: false,
    compile: {
      status: 'idle', // idle | running | success | failed
      engine: '',
      texVersion: '',
      errors: [],
      warnings: [],
      pdfUrl: '',
      pdfJobId: null,
      reviewPreview: false,
      pdfReviewPreview: false,
      logUrl: '',
      jobId: null,
      durationMs: 0,
    },
    pdfStamp: 0,
    previewVersion: 0,
    stats: null,
    versions: [],
    versionsStamp: 0, // 版本列表刷新信号（编译成功自动快照后递增）
    reviews: [],
    pendingChangesets: [],
    recentDeletions: [], // 当前项目会话内的恢复入口。原始文件仅存储在服务端。
    proposalReviewRequest: null, // { filePath, seq } | null —— 从外部面板直达待审提案弹窗
    lastSubmittedProposalSeq: 0, // 新待应用提案到达时递增，自动展开合并更改栏
    logContent: '',
    treeVersion: 0, // 树刷新信号
    workspaceVersion: 0, // 独立工作区目录的轻量失效信号
    // 搜索面板的当前文件命中（OverviewBar 标注 + CodeEditor 高亮用）
    searchMatches: null, // { file, items: [{ line, col, len }] } | null
    // 协作信息：项目在线协作者（awareness 聚合）与项目成员总数（含拥有者）
    onlineUsers: [], // [{ name, color }]
    memberCount: 0,
  }),
  getters: {
    diffReviewSyncing: (s) => !!(s.diffReview?.stale || s.diffReview?.refreshing || s.diffReview?.waitingForRoom),
    // 编辑锁定：项目级只读（归档/viewer）或审阅模式开启时，编辑器不可改内容
    editingLocked: (s) => !!(s.readOnly || s.reviewMode),
  },
  actions: {
    isCurrentProject(projectId, version) {
      return this.projectId === projectId && this.projectVersion === version;
    },
    async loadMembers() {
      const { projectId, projectVersion } = this;
      if (!projectId || DESKTOP) return;
      try {
        const r = await api.get(`/api/projects/${projectId}/members`);
        if (!this.isCurrentProject(projectId, projectVersion)) return;
        // 成员总数 = 拥有者 + 共享成员（拥有者不重复出现在 members 里）
        this.memberCount = 1 + (r.members?.length || 0);
      } catch {
        if (this.isCurrentProject(projectId, projectVersion)) this.memberCount = 0;
      }
    },
    async init(projectId) {
      const pendingChangesets = this.projectId === String(projectId) ? this.pendingChangesets : null;
      this.reset();
      // A restored background workspace can already have fetched its pending
      // reviews. Keep them visible until this editor refreshes the same list.
      if (pendingChangesets) this.pendingChangesets = pendingChangesets;
      // projectId 参数是项目唯一哈希 publicId(数字编号已不再解析):
      // 全部 API 路径与协同房间都携带该哈希,服务端按 public_id 解析
      const version = this.projectVersion;
      let response;
      try {
        response = await api.get(`/api/projects/${projectId}?summary=1`);
      } catch (error) {
        if (this.projectVersion !== version) return false;
        throw error;
      }
      if (this.projectVersion !== version) return false;
      const { project, myRole } = response;
      this.projectId = project.publicId || String(project.id);
      if (DESKTOP) this.reviewDrafts = loadReviewDrafts(this.projectId);
      this.project = project;
      this.myRole = myRole;
      this.readOnly = project.archived || project.deleted || myRole === 'viewer';
      // 只读项目（归档）不提供审阅入口：强制退出审阅模式并清理本地记忆
      if (this.readOnly && this.reviewMode) this.setReviewMode(false);
      // The main document must not wait for a potentially large directory scan
      // or for comments; both are independent and may finish later.
      if (project.mainFile) this.openFile(project.mainFile);
      const currentProjectId = this.projectId;
      const timer = setTimeout(() => {
        if (projectStartupTimers.get(this) === timer) projectStartupTimers.delete(this);
        if (!this.isCurrentProject(currentProjectId, version)) return;
        if (!DESKTOP) this.loadMembers();
        this.loadTree().catch(() => {});
        if (!DESKTOP) this.loadReviews().catch(() => {});
        this.loadPublishedPdf();
      }, 0);
      projectStartupTimers.set(this, timer);
      return true;
    },
    reset() {
      const version = this.projectVersion + 1;
      clearTimeout(projectStartupTimers.get(this));
      projectStartupTimers.delete(this);
      treeControllers.get(this)?.abort();
      treeControllers.delete(this);
      if (this.projectId) collaboration?.detachProjectCollab(this.projectId);
      reviewMutations.delete(this);
      reviewRefreshes.delete(this);
      reviewNotifications.delete(this);
      this.$reset();
      this.projectVersion = version;
    },
    async loadTree() {
      const { projectId, projectVersion } = this;
      if (!projectId) return false;
      const request = ++this.treeRequest;
      treeControllers.get(this)?.abort();
      const controller = new AbortController();
      treeControllers.set(this, controller);
      this.treeLoading = true;
      this.treeError = '';
      try {
        // _workspace is listed separately, on demand, by WorkspacePanel.
        const { tree, opaqueEntryCount = 0 } = await api.get(`/api/projects/${projectId}/tree?excludeWorkspace=1`, { signal: controller.signal });
        if (!this.isCurrentProject(projectId, projectVersion) || request !== this.treeRequest) return false;
        if (!Array.isArray(tree) || !Number.isSafeInteger(opaqueEntryCount) || opaqueEntryCount < 0) throw new Error('文件列表格式无效');
        this.tree = tree;
        this.treeOpaqueEntryCount = opaqueEntryCount;
        this.treeLoaded = true;
        this.treeVersion++;
        return true;
      } catch (error) {
        if (!this.isCurrentProject(projectId, projectVersion) || request !== this.treeRequest) return false;
        this.treeError = error?.message || '项目文件加载失败';
        throw error;
      } finally {
        if (treeControllers.get(this) === controller) treeControllers.delete(this);
        if (this.isCurrentProject(projectId, projectVersion) && request === this.treeRequest) this.treeLoading = false;
      }
    },
    markWorkspaceChanged() { this.workspaceVersion++; },
    openFile(path) {
      if (!this.openFiles.includes(path)) this.openFiles.push(path);
      this.activeFile = path;
    },
    closeFile(path) {
      const i = this.openFiles.indexOf(path);
      if (i >= 0) this.openFiles.splice(i, 1);
      if (this.diffReview?.filePath === path) this.closeDiffReview();
      if (this.activeFile === path) {
        this.activeFile = this.openFiles[Math.max(0, i - 1)] || '';
      }
    },
    async preparePathRemoval(paths) {
      const { projectId, projectVersion } = this;
      try {
        await desktopFiles?.flush(projectId);
        if (!this.isCurrentProject(projectId, projectVersion)) return false;
        for (const file of [...this.openFiles]) {
          if (paths.some(path => path === file || file.startsWith(path + '/'))) this.closeFile(file);
        }
        return true;
      } catch (error) {
        useUiStore().error(error.message);
        return false;
      }
    },
    async renamePath(path, newPath) {
      const { projectId, projectVersion } = this;
      if (DESKTOP) await desktopFiles.flush(projectId);
      const result = await api.patch(`/api/projects/${projectId}/files`, { path, newPath });
      if (!this.isCurrentProject(projectId, projectVersion)) return false;
      this.applyRenamedPath(result.path || path, result.newPath || newPath, result.mainFile);
      return true;
    },
    applyRenamedPath(path, newPath, mainFile) {
      const moved = (file) => typeof file !== 'string' ? file : file === path ? newPath : file.startsWith(path + '/') ? newPath + file.slice(path.length) : file;
      const remapAnchors = (anchors) => Object.fromEntries(Object.entries(anchors || {}).map(([file, value]) => [moved(file), value]));
      // Switching every tab releases old collaboration rooms and loads the new
      // paths from the server; never copy stale editor text into the new file.
      this.openFiles = [...new Set(this.openFiles.map(moved))];
      this.activeFile = moved(this.activeFile);
      if (this.project) this.project.mainFile = mainFile ?? moved(this.project.mainFile);
      this.restoredAnchors = remapAnchors(this.restoredAnchors);
      this.reviews = this.reviews.map(review => ({ ...review, filePath: moved(review.filePath) }));
      if (this.selection && moved(this.selection.file) !== this.selection.file) this.selection = null;
      if (this.searchMatches && moved(this.searchMatches.file) !== this.searchMatches.file) this.searchMatches = null;
      // Pending review-base requests must not reopen the old path after rename.
      ++this.reviewRequest;
      if (this.diffReview && moved(this.diffReview.filePath) !== this.diffReview.filePath) this.closeDiffReview();
      try {
        const key = `corelatex.view.${this.projectId}`;
        const saved = this.restoreViewState();
        saved.file = this.activeFile;
        saved.openFiles = [...this.openFiles];
        saved.anchors = remapAnchors(saved.anchors);
        localStorage.setItem(key, JSON.stringify(saved));
      } catch { /* Moving a file remains available when storage is unavailable. */ }
      this.loadPendingChangesets();
    },
    setSidebar(name) {
      this.sidebar = this.sidebar === name ? null : name;
    },
    setRightTab(name) {
      this.rightTab = this.rightTab === name ? null : name;
      if (this.rightTab === 'info') this.loadStats();
      if (this.rightTab === 'versions') this.loadVersions();
      if (this.rightTab === 'log') this.loadLog();
    },
    setReviewMode(on) {
      if (DESKTOP) return;
      this.reviewMode = !!on;
      localStorage.setItem('corelatex.reviewMode', this.reviewMode ? '1' : '0');
    },
    setEditorFontSize(n) {
      const v = Math.min(28, Math.max(10, Math.round(Number(n) || 13)));
      this.editorFontSize = v;
      localStorage.setItem('corelatex.editorFontSize', String(v));
    },
    _setReviewDraft(path, draft) {
      if (draft) this.reviewDrafts.set(path, draft);
      else if (!this.reviewDrafts.delete(path)) return;
      try {
        saveReviewDrafts(this.projectId, this.reviewDrafts);
        this.reviewDraftStorageError = false;
      } catch {
        if (!this.reviewDraftStorageError) useUiStore().error('审阅草稿暂存失败，关闭项目前请先保留修改或复制草稿。');
        this.reviewDraftStorageError = true;
      }
    },
    updateReviewDraft(dr, edits, index) {
      if (!DESKTOP || this.diffReview !== dr || !dr.reviewProof || this.reviewDrafts.get(dr.filePath)?.stale) return;
      this._setReviewDraft(dr.filePath, Object.keys(edits).length
        ? { revision: dr.revision, reviewProof: dr.reviewProof, edits, ...(dr.proposalId && { proposalId: dr.proposalId }) } : null);
      if (index != null) {
        dr.hunkIdx = index;
        dr.keepPos = true;
      }
    },
    _checkReviewDraft(path, snapshot) {
      const draft = this.reviewDrafts.get(path);
      if (!draft) return;
      const stale = !snapshot || !matchesReviewDraft(draft, snapshot);
      if (stale !== !!draft.stale) this._setReviewDraft(path, { ...draft, stale });
    },
    clearStaleReviewDraft(path) {
      if (!this.reviewDrafts.get(path)?.stale || this.reviewBusy) return;
      this._setReviewDraft(path, null);
      if (this.diffReview?.filePath === path) this.diffReview.signal++;
    },
    openReviewGroup(group) {
      return canReviewProposalInline(group)
        ? this.openDiffReview(group.proposalIds, group.filePath, false)
        : this.openDiffReview(group.appliedIds, group.filePath, true);
    },
    // SyncTeX and diagnostics point into the compiled text. A proposed file
    // may not exist on disk, and a local draft may have shifted later lines.
    async openCompiledReview(filePath) {
      if (this.diffReview?.filePath === filePath) return true;
      const group = groupPendingChangesetFiles(this.pendingChangesets).find(g => g.filePath === filePath);
      if (canReviewProposalInline(group) || (group?.appliedIds.length && this.reviewDrafts.has(filePath)))
        return this.openReviewGroup(group);
      return true;
    },
    async openDiffReview(changesetIds, filePath, applied = true, auto = false) {
      if (this.reviewBusy) return false;
      const proposalId = !applied && changesetIds[0];
      const proposal = () => this.pendingChangesets.find(cs => cs.id === proposalId);
      const proposalFile = () => pendingProposalText(proposal(), filePath);
      if (!applied && (!DESKTOP || changesetIds.length !== 1 || !proposalFile())) return false;
      const { projectId, projectVersion } = this;
      const request = ++this.reviewRequest;
      const isCurrent = () => this.isCurrentProject(projectId, projectVersion) && request === this.reviewRequest
        && (!auto || !proposalId || this._canAutoReviewProposal(proposalId, filePath));
      // A poll must not supersede an explicit review while its snapshot loads.
      const notifications = notificationsFor(this);
      if (!auto) notifications.manualReview = request;
      let snapshot;
      try { snapshot = await this._readDiffReview(filePath, isCurrent, undefined, proposalId); }
      finally { if (notifications.manualReview === request) delete notifications.manualReview; }
      if (!isCurrent() || !snapshot || (proposalId && !proposalFile())) return false;
      if (!snapshot.pending || snapshot.deleted) {
        this._checkReviewDraft(filePath, null);
        if (this.diffReview?.filePath === filePath) this.closeDiffReview();
        this.loadPendingChangesets();
        return false;
      }
      this._openReviewSnapshot(changesetIds, filePath, applied, auto, snapshot);
      // A delayed notification for a manually inspected round must not reopen it.
      if (proposalId) notifications.proposals.set(String(proposalId), proposal());
      return true;
    },
    async _readDiffReview(filePath, isCurrent, signal, proposalId) {
      const { projectId } = this;
      const saving = pendingReviewEdits(projectId, filePath, signal);
      if (saving) await saving;
      if (!isCurrent()) return null;
      const query = proposalId ? `&proposalId=${encodeURIComponent(proposalId)}` : '';
      const url = `/api/projects/${projectId}/review/base?file=${encodeURIComponent(filePath)}${query}`;
      // A newer list may arrive while opening a review or checking a closed
      // draft for compilation. An older response must not reactivate it.
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = await api.get(url, { cache: 'no-store', ...(signal ? { signal } : {}) });
        if (proposalId && snapshot.pending && (snapshot.proposalId !== proposalId || !snapshot.reviewProof)) break;
        if (DESKTOP && isCurrent() && !snapshot.missing) await desktopFiles.refresh(projectId, filePath);
        if (!proposalId || !snapshot.pending || !isCurrent()) return snapshot;
        const cs = this.pendingChangesets.find(c => c.id === proposalId);
        const revision = pendingProposalText(cs, filePath)?.reviewRevision;
        if (revision == null || revision <= snapshot.revision) return snapshot;
      }
      throw new Error('无法核对审阅版本，请重新打开。');
    },
    _openReviewSnapshot(changesetIds, filePath, applied, auto, snapshot) {
      if (typeof snapshot.current !== 'string' || snapshot.revision == null) throw new Error('审阅快照不完整，请重新加载');
      const base = snapshot.base ?? '';
      const hunks = snapshotHunks(base, snapshot.current);
      this._checkReviewDraft(filePath, { ...snapshot, hunks });
      if (this.diffReview?.missing && this.diffReview.filePath !== filePath) this.closeDiffReview();
      this.viewMode = 'code';
      this.diffReview = {
        changesetIds, filePath, applied, base, current: snapshot.current, revision: snapshot.revision, reviewProof: snapshot.reviewProof,
        // 手动进入审查时定位第一处。后台收到修改时只高亮，不移动阅读位置。
        ...(snapshot.proposalId && { proposalId: snapshot.proposalId, missing: !!snapshot.missing }),
        hunks, hunkIdx: hunks.length && !auto ? 0 : -1, signal: 0,
        stale: false, refreshing: false, waitingForRoom: false, busy: false,
        resume: auto, noJump: auto,
      };
    },
    _applyReviewSnapshot(dr, snapshot, nextHunkIdx = -1, decision = null) {
      if (this.diffReview !== dr) return false;
      const pending = snapshot.pending && !snapshot.deleted;
      if (dr.proposalId && typeof snapshot.missing === 'boolean') dr.missing = snapshot.missing;
      if (pending && (typeof snapshot.current !== 'string' || snapshot.revision == null)) throw new Error('审阅快照不完整，请重新加载');
      const base = snapshot.base ?? '';
      const hunks = pending ? snapshotHunks(base, snapshot.current) : [];
      const draft = this.reviewDrafts.get(dr.filePath);
      if (draft && decision) {
        this._setReviewDraft(dr.filePath, remainingReviewDraft(draft, dr, nextHunkIdx, decision, { ...snapshot, base, hunks }));
      } else if (draft) this._checkReviewDraft(dr.filePath, pending ? { ...snapshot, hunks } : null);
      if (!pending) {
        this.closeDiffReview();
        return true;
      }
      const changed = dr.revision !== snapshot.revision || dr.current !== snapshot.current || dr.base !== base
        || dr.reviewProof !== snapshot.reviewProof;
      dr.base = base;
      dr.current = snapshot.current;
      dr.revision = snapshot.revision;
      dr.reviewProof = snapshot.reviewProof;
      dr.hunks = hunks;
      if (nextHunkIdx >= 0 && dr.hunks.length) {
        // The next hunk takes the resolved hunk's position unless it was last.
        dr.hunkIdx = Math.min(nextHunkIdx, dr.hunks.length - 1);
        dr.keepPos = dr.resume = dr.noJump = false;
      } else if (changed || !dr.hunks.length) {
        dr.hunkIdx = -1;
        dr.keepPos = true;
      }
      dr.stale = false;
      dr.refreshing = false;
      dr.signal++;
      return true;
    },
    refreshDiffReview({ quiet = false, background = false, signal } = {}) {
      const dr = this.diffReview;
      if (!dr) return Promise.resolve(false);
      background = background && !dr.stale;
      const existing = reviewRefreshes.get(this);
      if (existing?.review === dr && existing.request === this.reviewRequest && !existing.signal?.aborted &&
          (!existing.background || background)) return existing.promise;
      const { projectId, projectVersion } = this;
      const request = ++this.reviewRequest;
      const isCurrent = () => !signal?.aborted && this.isCurrentProject(projectId, projectVersion) && this.diffReview === dr && request === this.reviewRequest;
      if (!background) {
        dr.stale = true;
        dr.refreshing = true;
        dr.signal++;
      }
      let promise;
      promise = (async () => {
        try {
          const snapshot = await this._readDiffReview(dr.filePath, isCurrent, signal, dr.proposalId);
          if (!isCurrent() || !snapshot) return false;
          const applied = this._applyReviewSnapshot(dr, snapshot);
          if (applied && !snapshot.pending) this.loadPendingChangesets();
          return applied;
        } catch (error) {
          if (isCurrent() && !quiet) useUiStore().error(error.message || '刷新审阅失败');
          return false;
        } finally {
          if (reviewRefreshes.get(this)?.promise === promise) {
            if (this.diffReview === dr && !background && dr.refreshing) {
              dr.refreshing = false;
              dr.signal++;
            }
            reviewRefreshes.delete(this);
          }
        }
      })();
      reviewRefreshes.set(this, { review: dr, request, promise, background, signal });
      return promise;
    },
    invalidateDiffReview(filePath) {
      const dr = this.diffReview;
      if (!dr || dr.filePath !== filePath) return;
      dr.stale = true;
      dr.signal++;
    },
    // Empty local hunks are never authority to accept server changesets.
    setDiffReviewHunks(hunks, keepPos = false) {
      if (!this.diffReview) return;
      this.diffReview.hunks = hunks.map(({ ranges, ...hunk }) => hunk);
      this.diffReview.hunkIdx = hunks.length ? Math.min(Math.max(this.diffReview.hunkIdx, -1), hunks.length - 1) : -1;
      this.diffReview.keepPos = keepPos;
      this.diffReview.signal++;
    },
    navDiffHunk(dir) {
      const dr = this.diffReview;
      const n = dr?.hunks?.length || 0;
      if (!n || this.reviewBusy || dr.busy || this.diffReviewSyncing) return;
      dr.hunkIdx = dr.hunkIdx < 0
        ? (dir < 0 ? n - 1 : 0)
        : ((dr.hunkIdx + dir) % n + n) % n;
      dr.keepPos = dr.resume = dr.noJump = false;
      dr.signal++;
    },
    // 直接跳到指定修改块（状态条点击用）
    gotoDiffHunk(i) {
      const dr = this.diffReview;
      const n = dr?.hunks?.length || 0;
      if (!n || this.reviewBusy || dr.busy || this.diffReviewSyncing) return;
      dr.hunkIdx = Math.max(0, Math.min(n - 1, Number(i) || 0));
      dr.keepPos = dr.resume = dr.noJump = false;
      dr.signal++;
    },
    _invalidateReviewReads() {
      ++this.reviewRequest;
      ++this.pendingRequest;
    },
    _beginReviewMutation() {
      if (this.reviewBusy || this.diffReview?.busy) return null;
      const token = { projectId: this.projectId, projectVersion: this.projectVersion, before: [...this.pendingChangesets] };
      reviewMutations.set(this, token);
      this.reviewBusy = true;
      this._invalidateReviewReads();
      return token;
    },
    async _endReviewMutation(token, hasAuthoritativeList = false) {
      if (reviewMutations.get(this) !== token) return;
      if (!this.isCurrentProject(token.projectId, token.projectVersion)) {
        reviewMutations.delete(this);
        return;
      }
      this._invalidateReviewReads();
      const notifications = notificationsFor(this);
      let refreshed = hasAuthoritativeList;
      if (!hasAuthoritativeList) notifications.pending = true;
      // Keep the operation locked until the server state after the write is
      // visible. A notification arriving during this read queues one more read.
      while (!hasAuthoritativeList && notifications.pending && reviewMutations.get(this) === token) {
        refreshed = await this.loadPendingChangesets({ mutation: token });
        if (!refreshed) break;
      }
      if (reviewMutations.get(this) !== token || !this.isCurrentProject(token.projectId, token.projectVersion)) return;
      reviewMutations.delete(this);
      if (!hasAuthoritativeList) this._invalidateReviewReads();
      this.reviewBusy = false;
      if (DESKTOP && token.action && needsReviewCompile(this.compile, token.before, this.pendingChangesets, token.action))
        this.reviewCompileRequested = true;
      if (hasAuthoritativeList && notifications.pending) void this.loadPendingChangesets();
      else if (refreshed) this._autoReviewNotifications(notifications);
    },
    async resolveCurrentHunk(action) {
      const dr = this.diffReview;
      const runtime = editorContexts.get(this)?.runtime || editorRuntime;
      const { view } = runtime;
      if (!dr || !view || this.activeFile !== dr.filePath || dr.busy || dr.refreshing || dr.waitingForRoom || this.reviewBusy || dr.hunkIdx < 0) return false;
      const draft = this.reviewDrafts.get(dr.filePath);
      if (DESKTOP && (this.editingLocked || draft?.stale)) return false;
      const token = this._beginReviewMutation();
      if (!token) return false;
      const { projectId, projectVersion } = this;
      const isCurrent = () => this.isCurrentProject(projectId, projectVersion) && this.diffReview === dr;
      dr.busy = true;
      let hasAuthoritativeList = false;
      try {
        const saving = pendingReviewEdits(projectId, dr.filePath);
        if (saving) await saving;
        if (!isCurrent() || this.activeFile !== dr.filePath || runtime.view !== view) return false;
        const expected = draft ? reviewDraftText(dr.current, dr.hunks, draft.edits) : dr.current;
        if (dr.stale || view.state.doc.toString() !== expected || (draft && !matchesReviewDraft(draft, dr))) {
          dr.hunkIdx = -1;
          await this.refreshDiffReview({ quiet: true });
          return false;
        }
        const hunkIdx = dr.hunkIdx;
        const hunk = dr.hunks[hunkIdx];
        if (!hunk || dr.revision == null) return false;
        const observed = dr.reviewProof ? {
          reviewProof: dr.reviewProof,
          ...(dr.base.length + dr.current.length <= MAX_REVIEW_REBASE_SOURCE_CHARS ? { base: dr.base } : {}),
        } : {};
        const snapshot = await api.post(`/api/projects/${projectId}/review/hunk`, {
          file: dr.filePath, action, revision: dr.revision, current: dr.current, ...observed,
          ...(dr.proposalId && { proposalId: dr.proposalId }),
          baseFrom: hunk.baseFrom, baseTo: hunk.baseTo, docFrom: hunk.docFrom, docTo: hunk.docTo,
          ...(action === 'accept' && draft?.edits[hunkIdx] != null ? { editedText: draft.edits[hunkIdx] } : {}),
        });
        const created = dr.missing && snapshot.missing === false && action === 'accept';
        if (DESKTOP && !snapshot.missing && !snapshot.deleted) await desktopFiles.refresh(projectId, dr.filePath);
        if (!isCurrent()) return false;
        this._invalidateReviewReads();
        const resolved = snapshot.resolved !== false;
        if (resolved) token.action = action;
        if (resolved && dr.proposalId) {
          for (const d of this.recentDeletions) if (d.id === dr.proposalId) d.proposalRevision++;
          // A local hunk decision advances both revisions, but isn't an incoming round.
          const remaining = snapshot.changesets?.find(cs => cs.id === dr.proposalId);
          if (remaining) notificationsFor(this).proposals.set(String(remaining.id), remaining);
        }
        if (!resolved) dr.hunkIdx = -1;
        this._applyReviewSnapshot(dr, snapshot, resolved ? hunkIdx : -1, resolved ? action : null);
        if (this.diffReview === dr && runtime.view === view) {
          dr.waitingForRoom = DESKTOP ? !desktopFiles.matchesReview(desktopFiles.get(projectId, dr.filePath), dr)
            : view.state.doc.toString() !== dr.current;
        }
        if (Array.isArray(snapshot.changesets)) {
          this._applyPendingChangesets(snapshot.changesets);
          hasAuthoritativeList = true;
        }
        if (resolved && snapshot.deleted) this.closeFile(dr.filePath);
        if (created || snapshot.deleted) await this.loadTree().catch(() => useUiStore().toast('文件已变更，文件列表刷新失败。', 'warn'));
        return resolved;
      } catch (error) {
        if (isCurrent()) {
          if (error.status === 409) {
            dr.hunkIdx = -1;
            await this.refreshDiffReview({ quiet: true });
            if (dr.proposalId && isCurrent()) useUiStore().error('原稿或待审内容已变化，请核对后再处理。');
          } else {
            useUiStore().error(error.message || '处理修改失败，未确认此次操作');
          }
        }
        return false;
      } finally {
        if (this.diffReview === dr) dr.busy = false;
        await this._endReviewMutation(token, hasAuthoritativeList);
      }
    },
    saveCurrentHunk() { return this.resolveCurrentHunk('accept'); },
    revertCurrentHunk() { return this.resolveCurrentHunk('revert'); },
    setDiffReviewFile(filePath) {
      if (this.diffReview) this.diffReview.filePath = filePath;
    },
    closeDiffReview() {
      ++this.reviewRequest;
      const virtual = this.diffReview?.missing && this.diffReview.filePath;
      this.diffReview = null;
      if (virtual && this.openFiles.includes(virtual)) this.closeFile(virtual);
    },
    // —— 阅读进度记忆:刷新/重进项目后恢复到上次浏览的文件与位置 ——
    // anchors[path] = 首个可见行占比(0~1),由 CodeEditor 滚动防抖写入
    setViewAnchor(path, ratio) {
      if (!this.projectId || !path) return;
      try {
        const key = `corelatex.view.${this.projectId}`;
        const raw = JSON.parse(localStorage.getItem(key) || '{}');
        raw.anchors = raw.anchors || {};
        raw.anchors[path] = ratio;
        localStorage.setItem(key, JSON.stringify(raw));
      } catch { /* 存储不可用时忽略 */ }
    },
    saveViewState() {
      if (!this.projectId) return;
      try {
        const key = `corelatex.view.${this.projectId}`;
        const raw = this.restoreViewState();
        // An explicitly empty workspace is a preference, not missing data.
        const virtual = this.diffReview?.missing && this.diffReview.filePath;
        raw.openFiles = this.openFiles.filter(path => path !== virtual);
        raw.file = this.activeFile === virtual ? raw.openFiles.at(-1) || '' : this.activeFile;
        localStorage.setItem(key, JSON.stringify(raw));
      } catch { /* 存储不可用时忽略 */ }
    },
    restoreViewState() {
      if (!this.projectId) return {};
      try {
        const saved = JSON.parse(localStorage.getItem(`corelatex.view.${this.projectId}`) || '{}');
        return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
      } catch { return {}; }
    },
    async saveCompileSettings(settings) {
      const { projectId, projectVersion } = this;
      if (!projectId) return false;
      if (this.compileSettingsSaving) throw new Error('编译设置正在保存，请稍后重试。');
      this.compileSettingsSaving = true;
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), COMPILE_SETTINGS_TIMEOUT_MS);
      let unregisterClose;
      try {
        const saving = api.patch(`/api/projects/${projectId}/compile/settings`, settings, { signal: controller.signal });
        unregisterClose = desktopFiles?.beforeClose(() => saving);
        const saved = await saving;
        if (!this.isCurrentProject(projectId, projectVersion) || !this.project) return false;
        if ((settings.engine !== undefined && (typeof saved?.engine !== 'string' || !saved.engine))
          || (settings.texVersion !== undefined && (typeof saved?.texVersion !== 'string' || !saved.texVersion))) {
          throw new Error('编译设置保存结果无效，请刷新后确认。');
        }
        if (settings.engine !== undefined) this.project.compileEngine = saved.engine;
        if (settings.texVersion !== undefined) this.project.texVersion = saved.texVersion;
        return true;
      } catch (error) {
        if (controller.signal.aborted) throw new Error('保存编译设置超时，结果可能已生效，请刷新后确认。');
        throw error;
      } finally {
        unregisterClose?.();
        clearTimeout(deadline);
        if (this.isCurrentProject(projectId, projectVersion)) this.compileSettingsSaving = false;
      }
    },
    async compileProject(engine, texVersion) {
      if (this.compile.status === 'running' || !this.projectId) return;
      if (this.compileSettingsSaving) throw new Error('编译设置正在保存，请稍后重试。');
      const { projectId, projectVersion } = this;
      const selectedEngine = engine || this.project?.compileEngine || (DESKTOP ? 'pdflatex' : undefined);
      const selectedVersion = texVersion || this.project?.texVersion || (DESKTOP ? 'system' : undefined);
      // A switch made while the compiler is running applies to the next job.
      // The result and its diagnostics must keep the settings used for this one.
      this.compile.engine = selectedEngine;
      this.compile.texVersion = selectedVersion;
      this.compile.status = 'running';
      this.compile.errors = [];
      this.compile.warnings = [];
      this.compile.jobId = null;
      this.compile.logUrl = '';
      this.logContent = '';
      const controller = new AbortController();
      const deadline = setTimeout(() => controller.abort(), 10 * 60 * 1000);
      try {
        const saving = pendingProjectEdits(projectId, controller.signal);
        if (saving) await saving;
        if (!this.isCurrentProject(projectId, projectVersion)) return;
        const current = () => this.isCurrentProject(projectId, projectVersion);
        const drafts = DESKTOP ? [...this.reviewDrafts].filter(([, draft]) => !draft.stale) : [];
        // Include edits from every reviewed file, even after closing its tab.
        // The server owns proposal contents and checks the signed hunk coordinates.
        const reviewDrafts = await Promise.all(drafts.map(async ([filePath, draft]) => {
          const input = await this._reviewTextDecision(filePath, 'preview', current, draft.proposalId, controller.signal);
          if (!input?.edits?.length || this.reviewDrafts.get(filePath) !== draft)
            throw new Error(`${filePath} 的审阅草稿已变化，请重新编译。`);
          return { ...input, ...(draft.proposalId && { proposalId: draft.proposalId }) };
        }));
        if (!current()) return;
        const r = await api.post(`/api/projects/${projectId}/compile`, {
          ...(selectedEngine && { engine: selectedEngine }), ...(selectedVersion && { texVersion: selectedVersion }),
          ...(reviewDrafts.length && { reviewDrafts }), persistSelection: false,
        }, { signal: controller.signal });
        if (!this.isCurrentProject(projectId, projectVersion)) return;
        const errors = r.errors?.length ? r.errors : r.status === 'failed'
          ? [{ source: 'compiler', file: '', line: 0, message: r.compileEvidence?.message || '编译未生成 PDF，请查看本次编译日志。' }]
          : [];
        this.compile = {
          status: r.status,
          engine: r.engine || selectedEngine,
          errors,
          warnings: r.warnings || [],
          pdfUrl: r.status === 'success' ? r.pdfUrl || '' : this.compile.pdfUrl,
          pdfJobId: r.status === 'success' ? r.pdfJobId ?? null : this.compile.pdfJobId,
          reviewPreview: !!r.reviewPreview,
          pdfReviewPreview: r.status === 'success' ? !!r.reviewPreview : this.compile.pdfReviewPreview,
          logUrl: r.logUrl || '',
          jobId: r.jobId,
          durationMs: r.durationMs || 0,
          texVersion: r.texVersion || selectedVersion || (DESKTOP ? 'system' : '2024'),
        };
        if (r.status === 'success') {
          this.pdfStamp++;
          if (!r.reviewPreview) this.versionsStamp++;
        }
        this.loadStats();
        if (this.rightTab === 'log') this.loadLog();
      } catch (e) {
        if (!this.isCurrentProject(projectId, projectVersion)) return;
        const error = controller.signal.aborted
          ? new Error('等待编译结果超时，服务器可能仍在处理，请稍后查看日志。')
          : e;
        this.compile.status = 'failed';
        this.compile.errors = [{ source: 'request', file: '', line: 0, message: error?.message || '编译失败' }];
        throw error;
      } finally { clearTimeout(deadline); }
    },
    async loadPublishedPdf({ refresh = false } = {}) {
      const { projectId, projectVersion, pdfStamp } = this;
      if (!projectId || (!refresh && this.compile.pdfUrl)) return;
      try {
        const r = await api.get(`/api/projects/${projectId}/compile/output`, { cache: 'no-store' });
        if (!this.isCurrentProject(projectId, projectVersion) || this.pdfStamp !== pdfStamp
            || (!refresh && this.compile.pdfUrl) || !r?.pdfUrl) return;
        if (refresh) {
          // Published job numbers are independent of isolated review builds.
          // A poll must never replace the current review PDF or its errors.
          const id = r.pdfJobId;
          if (this.compile.reviewPreview || this.compile.pdfReviewPreview ||
              !Number.isSafeInteger(id) || this.compile.status === 'running' ||
              id <= (this.compile.jobId || 0) || id <= (Number(this.compile.pdfJobId) || 0)) return;
          this.compile = { status: 'success', jobId: id, pdfJobId: id, pdfUrl: r.pdfUrl,
            engine: '', texVersion: '', durationMs: 0, errors: [], warnings: [],
            logUrl: `/api/projects/${projectId}/log?jobId=${id}` };
          this.logContent = '';
          if (this.rightTab === 'log') void this.loadLog();
          this.versionsStamp++;
        }
        this.compile.pdfUrl = r.pdfUrl;
        this.compile.pdfJobId = r.pdfJobId ?? null;
        this.pdfStamp++;
      } catch { /* The project may have no successful build yet. */ }
    },
    async loadStats() {
      const { projectId, projectVersion } = this;
      if (!projectId) return;
      try {
        const stats = await api.get(`/api/projects/${projectId}/stats`);
        if (this.isCurrentProject(projectId, projectVersion)) this.stats = stats;
      } catch {}
    },
    async loadVersions() {
      const { projectId, projectVersion } = this;
      if (!projectId) return;
      const r = await api.get(`/api/projects/${projectId}/versions`);
      if (this.isCurrentProject(projectId, projectVersion)) this.versions = r.versions;
    },
    async loadLog() {
      const { projectId, projectVersion } = this;
      const { jobId, status, logUrl } = this.compile;
      if (!projectId || status === 'running') return;
      // A request rejected before a job exists has no log. The unqualified
      // endpoint would otherwise return a previous, unrelated compilation.
      if (status === 'failed' && !jobId && !logUrl) {
        this.logContent = this.compile.errors.map(issue => issue.message).join('\n');
        return;
      }
      const current = () => this.isCurrentProject(projectId, projectVersion)
        && this.compile.jobId === jobId && this.compile.status === status;
      try {
        const res = await api.raw(logUrl || `/api/projects/${projectId}/log`);
        const text = await res.text();
        if (current()) this.logContent = text;
      } catch {
        if (current()) this.logContent = '';
      }
    },
    async loadReviews() {
      const { projectId, projectVersion } = this;
      if (!projectId || DESKTOP) return;
      const r = await api.get(`/api/projects/${projectId}/reviews`);
      if (this.isCurrentProject(projectId, projectVersion)) this.reviews = r.reviews;
    },
    async addReview({ filePath, start, end, quotedText, content }) {
      if (DESKTOP) return;
      const r = await api.post(`/api/projects/${this.projectId}/reviews`, {
        filePath, start, end, quotedText, content,
      });
      await this.loadReviews();
      return r.review;
    },
    async resolveReview(id) {
      if (DESKTOP) return;
      await api.post(`/api/projects/${this.projectId}/reviews/${id}/resolve`);
      await this.loadReviews();
    },
    async deleteReview(id) {
      if (DESKTOP) return;
      await api.del(`/api/projects/${this.projectId}/reviews/${id}`);
      await this.loadReviews();
    },
    // Persisted SSE bodies describe their creation time, not current review
    // state. Treat them as notifications and read the authoritative state.
    reconcileChangeset(cs) {
      if (cs?.id != null) notificationsFor(this).ids.add(String(cs.id));
      return this.loadPendingChangesets();
    },
    async loadPendingChangesets({ mutation = null, notifyProposals = false } = {}) {
      const { projectId, projectVersion } = this;
      if (!projectId) return false;
      const notifications = notificationsFor(this);
      notifications.notifyProposals ||= notifyProposals;
      if (this.reviewBusy && (!mutation || reviewMutations.get(this) !== mutation)) { notifications.pending = true; return false; }
      notifications.pending = false;
      const request = ++this.pendingRequest;
      try {
        const r = await api.get(`/api/projects/${projectId}/changesets?status=pending`, { cache: 'no-store' });
        if (!this.isCurrentProject(projectId, projectVersion) || request !== this.pendingRequest) return false;
        this._applyPendingChangesets(r.changesets || []);
      } catch { return false; /* 刷新失败时保留现有审阅 */ }
      if (!this.reviewBusy) this._autoReviewNotifications(notifications);
      return true;
    },
    _applyPendingChangesets(records) {
      const changesets = records.filter(cs => !cs.status || cs.status === 'pending');
      const previous = this.pendingChangesets;
      const updated = cs => previous.some(old => old.id === cs.id && old.proposalRevision !== cs.proposalRevision);
      this.pendingChangesets = changesets;
      if (DESKTOP && hasLiveReview(this.compile) &&
          reviewBatchKey(previous.filter(requiresManualReview)) !== reviewBatchKey(changesets.filter(requiresManualReview)))
        this.reviewCompileRequested = true;
      for (const d of this.recentDeletions) {
        const cs = changesets.find(c => c.id === d.id);
        if (cs?.proposalRevision != null) d.proposalRevision = cs.proposalRevision;
      }
      const matches = (cs, path, proposalId) => proposalId
        ? cs.id === proposalId && pendingProposalText(cs, path)
        : cs.files?.some(f => f.filePath === path && (!f.status || f.status === 'pending') && changesetFileApplied(cs, f));
      // A proposal revision also changes for edits in sibling files. Only a
      // newer file revision invalidates a signed draft, even on a closed tab.
      const outdated = (cs, path, review) => {
        if (!review.proposalId) return false;
        const revision = pendingProposalText(cs, path)?.reviewRevision;
        return revision == null ? !this.reviewBusy && updated(cs) : revision > review.revision;
      };
      for (const [path, draft] of this.reviewDrafts) {
        const cs = changesets.find(c => matches(c, path, draft.proposalId));
        if (!cs || outdated(cs, path, draft)) this._checkReviewDraft(path, null);
      }
      const dr = this.diffReview;
      if (dr) {
        const matching = changesets.filter(c => matches(c, dr.filePath, dr.proposalId));
        if (!matching.length) return this.closeDiffReview();
        dr.changesetIds = matching.map(c => c.id);
        if (outdated(matching[0], dr.filePath, dr)) {
          dr.hunkIdx = -1;
          if (this.reviewBusy || notificationsFor(this).manualReview === this.reviewRequest) this.invalidateDiffReview(dr.filePath);
          else {
            // Supersede an in-flight read for the previous round.
            if (updated(matching[0])) ++this.reviewRequest;
            void this.refreshDiffReview({ quiet: true });
          }
        }
      }
    },
    _autoReviewNotifications(notifications) {
      // Focus reads refresh open reviews silently. SSE, polling and individual
      // responses share one record of the last round shown for each proposal.
      const { proposals, ids, notifyProposals } = notifications;
      const pending = new Set(this.pendingChangesets.map(cs => String(cs.id)));
      for (const id of proposals.keys()) if (!pending.has(id)) proposals.delete(id);
      for (const cs of this.pendingChangesets) {
        const id = String(cs.id);
        const manual = requiresManualReview(cs);
        if (!ids.has(id) && !(notifyProposals && manual)) continue;
        const previous = proposals.get(id);
        if (manual) {
          proposals.set(id, cs);
          if (previous && previous.proposalRevision === cs.proposalRevision) continue;
        }
        this._autoReviewChangeset(cs, previous);
      }
      notifications.ids.clear();
      notifications.notifyProposals = false;
    },
    upsertChangeset(cs) {
      ++this.pendingRequest; // A successful write response supersedes earlier list reads.
      const changesets = [...this.pendingChangesets];
      const i = changesets.findIndex(c => c.id === cs.id);
      if (i >= 0) changesets[i] = cs;
      else changesets.unshift(cs);
      this._applyPendingChangesets(changesets);
      if (!this.reviewBusy) {
        const notifications = notificationsFor(this);
        notifications.ids.add(String(cs.id));
        this._autoReviewNotifications(notifications);
      }
    },
    requestProposalReview(filePath = null) {
      this.proposalReviewRequest = { filePath: filePath || null, seq: Date.now() };
    },
    clearProposalReviewRequest() {
      this.proposalReviewRequest = null;
    },
    _canAutoReviewProposal(id, path) {
      if (this.reviewBusy || this.diffReview || notificationsFor(this).manualReview === this.reviewRequest
          || this.editingLocked || this.viewMode !== 'code'
          || this.activeFile !== path || this.reviewDrafts.has(path)) return false;
      const file = desktopFiles.get(this.projectId, path);
      if (file?.dirty || file?.saving) return false;
      const group = groupPendingChangesetFiles(this.pendingChangesets).find(g => g.filePath === path);
      return canReviewProposalInline(group) && group.proposalIds[0] === id;
    },
    _autoReviewChangeset(cs, previous) {
      // 未应用提案（如确认模式或任务中断后直接提交的待审方案）到达时自动展开合并更改栏。
      if (
        cs.status === 'pending' &&
        cs.files?.some((f) => (!f.status || f.status === 'pending') && !changesetFileApplied(cs, f))
      ) {
        this.lastSubmittedProposalSeq++;
      }
      const file = DESKTOP && this.activeFile && pendingProposalText(cs, this.activeFile);
      if (file) {
        if (file.reviewRevision != null && pendingProposalText(previous, this.activeFile)?.reviewRevision === file.reviewRevision) return;
        if (this._canAutoReviewProposal(cs.id, this.activeFile)) {
          this.openDiffReview([cs.id], this.activeFile, false, true).catch(() => {});
        }
        return;
      }
      // agent 新一轮修改完成 → 自动进入/刷新当前打开文件的审阅(高亮实时出现,无需手动点审查)。
      // 关联该文件的全部待确认变更集:审阅完成后一次性清理,不留僵尸记录。
      // 只出现高亮，不定位滚动；用户导航时才选中并跳到修改处。
      if (
        !this.reviewBusy && cs.status === 'pending' &&
        this.activeFile &&
        cs.files?.some((f) => f.filePath === this.activeFile &&
          (!f.status || f.status === 'pending') && changesetFileApplied(cs, f))
      ) {
        if (this.diffReview?.filePath === this.activeFile) {
          void this.refreshDiffReview({ quiet: true, background: true });
          return;
        }
        const ids = this.pendingChangesets
          .filter((c) => c.status === 'pending' && c.files?.some((f) =>
            f.filePath === this.activeFile && (!f.status || f.status === 'pending') && changesetFileApplied(c, f)))
          .map((c) => c.id);
        this.openDiffReview(ids.length ? ids : [cs.id], this.activeFile, true, true).catch(() => {});
      }
    },
    async loadProposalDiffs(ids, filePath) {
      const { projectId, projectVersion } = this;
      const saving = pendingReviewEdits(projectId, filePath);
      if (saving) await saving;
      if (!this.isCurrentProject(projectId, projectVersion)) return [];
      return Promise.all(ids.map(async id => {
        const diff = await api.get(`/api/projects/${projectId}/changesets/${id}/diff?file=${encodeURIComponent(filePath)}`, { cache: 'no-store' });
        return { ...diff, id };
      }));
    },
    async _requestChangesetResolution(action, id, filePath, { expectedRevision, reviewedContentHash, confirmDeletion = false, confirmFile = false, isActive }) {
      const { projectId, projectVersion } = this;
      const review = pendingFileReview(this.pendingChangesets, id, filePath);
      const restore = action === 'restore';
      const confirming = confirmDeletion || confirmFile;
      if (this.editingLocked || ((review || restore) && !filePath)) return false;
      if (review && action === 'accept' && !confirming) return false;
      if (confirming && (!review || !reviewedContentHash || action !== 'accept' ||
          confirmDeletion !== (review.kind === 'delete') || confirmFile !== ['add', 'replace'].includes(review.kind))) return false;
      // 放弃未写入项目的提案不会改动文件，即使本地草稿无法保存也允许放弃。
      const changingFile = confirming || (action === 'revert' && review?.applied);
      if (this.reviewDrafts.get(filePath)?.proposalId === id) return false;
      if (changingFile && this.reviewDrafts.has(filePath)) return false;
      const saving = ((DESKTOP && !review && !restore) || changingFile || (action === 'accept' && filePath)) && pendingReviewEdits(projectId, filePath);
      if (saving) await saving;
      if (!this.isCurrentProject(projectId, projectVersion) || this.editingLocked || (isActive && !isActive())) return false;
      if (changingFile && saving) throw new Error('文件有新的编辑，请重新核对后再处理。');
      const url = `/api/projects/${projectId}/changesets/${id}`;
      let r;
      try {
        r = await api.post(`${url}/${action}`, {
          ...(filePath ? { filePath } : {}), expectedRevision,
          ...(reviewedContentHash ? { reviewedContentHash } : {}),
          ...(confirmDeletion ? { confirmDeletion: true } : {}),
          ...(confirmFile ? { confirmFile: true } : {}),
        });
      } catch (error) {
        // 网络中断时写入可能已经成功。只读取原提案核实，绝不自动重试写入。
        if (!(changingFile || restore) || error.status < 500 || !this.isCurrentProject(projectId, projectVersion)) throw error;
        r = await api.get(url, { cache: 'no-store' }).catch(() => null);
        if (!r) throw error;
      }
      if (!this.isCurrentProject(projectId, projectVersion)) return false;
      this._invalidateReviewReads();
      if (changingFile || restore) {
        const status = confirming ? 'accepted' : 'reverted';
        const kind = restore ? 'delete' : review.kind;
        if (r.changeset?.proposalRevision !== expectedRevision ||
            !r.changeset.files?.some(f => f.filePath === filePath && fileReviewKind(f) === kind && f.status === status)) {
          throw new Error('无法确认文件变更的处理结果，请重新核对文件。');
        }
      }
      if (restore) {
        this.recentDeletions = this.recentDeletions.filter(d => d.id !== id || d.filePath !== filePath);
      } else if (changingFile) {
        this._recordFileDecision(action, review);
      }
      if (r.changeset) this.upsertChangeset(r.changeset);
      else await this.loadPendingChangesets();
      try { await this.loadTree(); }
      catch (error) {
        if (!review && !restore) throw error;
        if (this.isCurrentProject(projectId, projectVersion)) useUiStore().toast('操作已完成，文件列表刷新失败。', 'warn');
      }
      return true;
    },
    _recordFileDecision(action, { id, filePath, kind, applied, proposalRevision }) {
      if (action === 'revert' && !applied) return;
      if (kind === 'delete') {
        this.closeFile(filePath);
        this.recentDeletions.unshift({ id, filePath, kind, proposalRevision, deleted: true });
      } else if (action === 'revert' && kind === 'add') this.closeFile(filePath);
      else if (this.activeFile === filePath) this.previewVersion++;
    },
    async _resolveSingleChangeset(action, id, filePath, expectedRevision, options) {
      // The dialog passes the revision of the diff it actually displayed.
      // Other actions bind once at their start, before any write or refresh.
      const revision = expectedRevision ?? this.pendingChangesets.find(cs => String(cs.id) === String(id))?.proposalRevision ?? 0;
      const token = this._beginReviewMutation();
      if (!token) return false;
      try {
        const resolved = await this._requestChangesetResolution(action, id, filePath, { ...options, expectedRevision: revision });
        if (resolved) token.action = action;
        return resolved;
      }
      finally { await this._endReviewMutation(token); }
    },
    acceptChangeset(id, filePath, expectedRevision, reviewedContentHash, { confirmDeletion = false, confirmFile = false } = {}) {
      if ((confirmDeletion || confirmFile) && expectedRevision == null) return false;
      return this._resolveSingleChangeset('accept', id, filePath, expectedRevision,
        { reviewedContentHash, confirmDeletion: confirmDeletion === true, confirmFile: confirmFile === true });
    },
    revertChangeset(id, filePath, expectedRevision) { return this._resolveSingleChangeset('revert', id, filePath, expectedRevision); },
    restoreDeletedFile(id, filePath, expectedRevision) {
      if (!this.recentDeletions.some(d => d.id === id && d.filePath === filePath && d.proposalRevision === expectedRevision)) return false;
      return this._resolveSingleChangeset('restore', id, filePath, expectedRevision);
    },
    async applyProposalForReview(ids, filePath, expectedRevisions = null) {
      const list = Array.isArray(ids) ? ids : [ids];
      if (!list.length || list.some(id => {
        const cs = this.pendingChangesets.find(entry => String(entry.id) === String(id));
        return !cs || requiresManualReview(cs) || pendingFileReview([cs], id, filePath);
      })) return false;
      const token = this._beginReviewMutation();
      if (!token) return false;
      const { projectId, projectVersion } = this;
      const current = () => this.isCurrentProject(projectId, projectVersion);
      let applied = false;
      try {
        const saving = (DESKTOP || filePath) && pendingReviewEdits(projectId, filePath);
        if (saving) await saving;
        if (!current()) return false;
        for (const id of list) {
          if (!current()) return false;
          const revision = expectedRevisions?.[id] ?? this.pendingChangesets.find((cs) => String(cs.id) === String(id))?.proposalRevision ?? 0;
          const r = await api.post(`/api/projects/${projectId}/changesets/${id}/apply`, {
            ...(filePath ? { filePath } : {}),
            expectedRevision: revision,
          });
          if (!current()) return false;
          this._invalidateReviewReads();
          token.action = 'apply';
          if (r.changeset) this.upsertChangeset(r.changeset);
        }
        await this.loadPendingChangesets({ mutation: token });
        if (!current()) return false;
        await this.loadTree();
        if (!current()) return false;
        applied = true;
      } finally {
        await this._endReviewMutation(token);
      }
      if (applied && filePath && current()) {
        this.openFile(filePath);
        const appliedIds = this.pendingChangesets
          .filter((c) => c.status === 'pending' && c.files?.some((f) => f.filePath === filePath && (!f.status || f.status === 'pending') && changesetFileApplied(c, f)))
          .map((c) => c.id);
        if (appliedIds.length) {
          await this.openDiffReview(appliedIds, filePath, true);
        }
      }
      return applied;
    },
    async _reviewTextDecision(path, action, current, proposalId, signal) {
      const dr = this.diffReview;
      const draft = this.reviewDrafts.get(path);
      const observed = proposalId && dr?.proposalId === proposalId && dr.filePath === path ? dr.reviewProof : null;
      const snapshot = await this._readDiffReview(path, current, signal, proposalId);
      if (!current()) return null;
      if (draft !== this.reviewDrafts.get(path) || (observed && (dr.stale || observed !== snapshot?.reviewProof))) {
        throw new Error(`${path} 已变化，请重新核对待审内容。`);
      }
      if (draft) {
        const hunks = snapshot?.pending && !snapshot.deleted ? snapshotHunks(snapshot.base ?? '', snapshot.current) : [];
        this._checkReviewDraft(path, snapshot && { ...snapshot, hunks });
        if (this.reviewDrafts.get(path)?.stale) throw new Error(`${path} 已变化，请先处理旧版审阅草稿。`);
        if (action === 'accept' || action === 'preview') return { filePath: path, revision: snapshot.revision, current: snapshot.current,
          reviewProof: snapshot.reviewProof, edits: reviewEdits(hunks, draft.edits) };
      }
      if (!snapshot?.pending) return null;
      if (snapshot.revision == null || typeof snapshot.current !== 'string') throw new Error('审阅快照不完整，请刷新后重试');
      return { filePath: path, revision: snapshot.revision, current: snapshot.current,
        ...(proposalId && { reviewProof: snapshot.reviewProof, edits: [] }) };
    },
    _syncReviewConflict(results) {
      const dr = this.diffReview;
      const latest = results.find(item => item.filePath === dr?.filePath);
      if (latest && dr) {
        dr.hunkIdx = -1;
        this._applyReviewSnapshot(dr, latest);
      }
      const changed = results.find(item => item.stale && item.pending && !item.deleted);
      if (changed && changed.filePath !== dr?.filePath) {
        const group = groupPendingChangesetFiles(this.pendingChangesets).find(file => file.filePath === changed.filePath);
        if (group) this._openReviewSnapshot(group.appliedIds, changed.filePath, true, true, changed);
      }
    },
    async resolvePendingChangesets(action, options = {}) {
      if (!['accept', 'revert'].includes(action)) throw new Error('未知审阅操作');
      const { projectId, projectVersion } = this;
      const current = () => this.isCurrentProject(projectId, projectVersion);
      const ready = () => current() && !this.editingLocked && (options.isActive?.() ?? true);
      if (!ready()) return false;
      const dr = this.diffReview;
      if (dr?.proposalId && this.diffReviewSyncing && (!options.filePath || options.filePath === dr.filePath)) return false;
      const plan = planReview(this.pendingChangesets, options);
      if (plan.proposals.some(item => this.reviewDrafts.get(item.filePath)?.stale)) return false;
      // A targeted proposal already has its own diff and conflict handling.
      if (options.filePath && !plan.text.length && plan.proposals.length === 1) {
        const { id, filePath, expectedRevision } = plan.proposals[0];
        // Manual approvals without a displayed diff use the same baseline
        // check as “全部应用”. A conflict reopens the preview for explicit review.
        const cs = this.pendingChangesets.find(cs => cs.id === id);
        if (!pendingProposalText(cs, filePath) && (action !== 'accept' || !requiresManualReview(cs))) {
          return this._resolveSingleChangeset(action, id, filePath, expectedRevision, { isActive: options.isActive });
        }
      }
      const token = this._beginReviewMutation();
      if (!token) return false;
      try {
        const request = await prepareReviewBatch(this, plan, action, ready, pendingReviewEdits);
        if (!request || !ready()) return false;
        const result = await submitReviewBatch(projectId, request, current);
        if (!result || !current()) return false;
        this._invalidateReviewReads();
        if (result.synchronized) {
          if (Array.isArray(result.changesets)) this._applyPendingChangesets(result.changesets);
          this._syncReviewConflict(result.results || []);
          return false;
        }
        token.action = action;
        for (const item of plan.items) this._recordFileDecision(action, item);
        for (const { filePath, id } of result.proposalResults || []) {
          if (this.reviewDrafts.get(filePath)?.proposalId === id) this._setReviewDraft(filePath, null);
          const dr = this.diffReview;
          if (dr?.proposalId === id && dr.filePath === filePath) {
            if (action === 'accept') dr.missing = false;
            this.closeDiffReview();
          }
        }
        for (const item of result.results || []) {
          if (item.resolved) this._setReviewDraft(item.filePath, null);
          if (!item.pending && item.filePath === this.diffReview?.filePath) this.closeDiffReview();
          if (item.resolved && item.deleted) this.closeFile(item.filePath);
        }
        if (Array.isArray(result.changesets)) this._applyPendingChangesets(result.changesets);
        if (DESKTOP) await desktopFiles.refresh(projectId);
        if (!current()) return false;
        await this.loadTree();
        if (result.textUnverified) throw new Error('文件变更已核实，未收到正文审阅结果，请核对正文。');
        return current();
      } finally { await this._endReviewMutation(token); }
    },
  },
};
const useDefaultEditorStore = defineStore('editor', editorOptions);
export function createProjectEditorStore(key, pinia) {
  return defineStore(`editor.project.${key}`, editorOptions)(pinia);
}
export function useEditorStore(pinia) {
  if (!pinia) {
    const context = useProjectContext();
    if (context?.editor) return context.editor;
  }
  return useDefaultEditorStore(pinia);
}
useEditorStore.$id = 'editor';
