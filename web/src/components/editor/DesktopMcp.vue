<script setup>
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { Connection, CopyDocument, FolderOpened, Lock } from '@element-plus/icons-vue';
import { desktopFiles } from '#editor-files';
import { api } from '../../api.js';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { useWorkspaceContext } from '../../lib/projectContext.js';
import { createDesktopMcpProject, mcpResultLabels, mcpTaskLabel } from '../../lib/desktopMcpProject.js';
import DesktopMcpAccess from './DesktopMcpAccess.vue';
import DesktopMcpTasks from './DesktopMcpTasks.vue';

const repository = 'https://github.com/Loong-qin/CoreLatex-MCP';
const store = useEditorStore();
const ui = useUiStore();
const mcpWorkspace = useWorkspaceContext()?.mcp;
const { projectId } = store;
const sharedObserver = mcpWorkspace?.projects.get(projectId);
const observer = sharedObserver ?? createDesktopMcpProject(store);
const { endpoint, options, current, status, enabled, activities, waiting, busy, syncError,
  updateStatus, refresh, beginAction, endAction } = observer;
const visible = ref(false);
const recentTasks = computed(() => status.value?.recentTasks || []);
const hasTasks = computed(() => !!(activities.value.length || recentTasks.value.length));
const showTasks = ref(false);
const newResult = ref('');
watch([visible, showTasks], ([open, tasks]) => {
  if (open && tasks) newResult.value = '';
});
const scopes = [{ id: 'follow', name: '自动跟随' }, { id: 'project', name: '仅此项目' }];
const scope = ref('follow');
const follow = computed(() => scope.value === 'follow');
const selected = computed(() => status.value?.[scope.value]);
const connected = computed(() => status.value?.follow?.active || status.value?.project.active);
const mode = ref('read');
const extended = ref(false);
const manageProjects = ref(false);
const answers = ref(Object.create(null));
const error = ref('');
const issued = ref(false);
function matchesPermissions(grant, permissions) {
  return grant?.mode === permissions.mode && grant.extended === !!permissions.extended &&
    grant.manageProjects === !!permissions.manageProjects;
}
const permissions = computed(() => ({
  mode: mode.value,
  ...(extended.value && { extended: true }),
  ...(manageProjects.value && { manageProjects: true }),
}));
const changed = computed(() => !!selected.value?.enabled && !matchesPermissions(selected.value, permissions.value));
const canAuthorize = computed(() => !store.readOnly && !syncError.value && !!selected.value && !busy.value);
const canCopy = computed(() => issued.value && matchesPermissions(selected.value, permissions.value));
const manualCopy = ref(false);
const field = ref(null);
watch(() => current() && !syncError.value && !['generate', 'revoke'].includes(busy.value) &&
  !!(status.value?.project.extended || status.value?.follow?.extended), (allowed, _, onCleanup) => {
  const readers = mcpWorkspace?.editorReaders;
  if (!allowed || !readers) return;
  readers.add(store);
  onCleanup(() => readers.delete(store));
}, { flush: 'sync' });
function stateLabel(id) {
  if (syncError.value) return '状态未知';
  if (!status.value) return '读取中';
  const grant = status.value[id];
  if (!grant) return '不支持';
  if (!grant.enabled) return '未授权';
  return grant.active ? '已连接' : '已授权';
}
function grantLabel(grant) {
  if (!grant?.enabled) return '';
  return [grant.mode === 'repair' ? '修复' : '只读', grant.extended && '完整工具', grant.manageProjects && '项目管理']
    .filter(Boolean).join(' · ');
}
const scopeOptions = computed(() => scopes.map(({ id, name }) => {
  const grant = status.value?.[id];
  const state = stateLabel(id);
  return { id, name, state, disabled: !grant, active: !!grant?.active && !syncError.value,
    title: [name, !syncError.value && grantLabel(grant), state].filter(Boolean).join(' · ') };
}));
const summary = computed(() => [
  ...activities.value.map(mcpTaskLabel),
  ...scopeOptions.value.map(option => option.title),
].join('\n'));
const trigger = computed(() => {
  if (syncError.value) return 'MCP · 连接异常';
  if (waiting.value) return 'MCP · 待回答';
  if (activities.value.length > 1) return `MCP · ${activities.value.length} 个任务`;
  const label = activities.value.length ? mcpTaskLabel(activities.value[0]) : newResult.value;
  return label ? 'MCP · ' + label : 'MCP 插件';
});

// The private configuration belongs only to this opening of the dialog.
// Keep it out of the project store, cached status and rendered markup.
let config = '';
let opening = 0;
let deactivated = false;

function hideManualCopy() {
  if (field.value) field.value.value = '';
  manualCopy.value = false;
}
function clearConfig() {
  config = '';
  issued.value = false;
  hideManualCopy();
}
function close() {
  ++opening;
  visible.value = false;
  clearConfig();
}
function selectPermissions() {
  mode.value = selected.value?.mode || 'read';
  extended.value = !!selected.value?.extended;
  manageProjects.value = !!selected.value?.manageProjects;
}
watch(scope, () => {
  ++opening;
  clearConfig();
  error.value = '';
  selectPermissions();
}, { flush: 'sync' });
watch([mode, extended, manageProjects], () => {
  if (manualCopy.value) {
    hideManualCopy();
    error.value = '';
  }
}, { flush: 'sync' });
async function open() {
  const session = opening;
  selectPermissions();
  showTasks.value = hasTasks.value;
  visible.value = true;
  error.value = '';
  await refresh();
  // A question can arrive between the last poll and the opening read.
  // Respect an explicit view or permission change while the read was pending.
  if (visible.value && session === opening && !busy.value && !issued.value) showTasks.value = hasTasks.value;
}
function switchView(tasks) {
  if (busy.value || tasks === showTasks.value) return;
  ++opening;
  hideManualCopy();
  error.value = '';
  showTasks.value = tasks;
}
watch(status, (next, last) => {
  if (!next) return;
  // A desktop service predating automatic switching only understands the
  // per-project endpoint. Never send it a follow request as a fallback.
  if (!next.follow) scope.value = 'project';
  const previous = last?.[scope.value];
  if (selected.value.mode !== previous?.mode || selected.value.enabled !== previous?.enabled ||
      selected.value.extended !== previous?.extended || selected.value.manageProjects !== previous?.manageProjects) {
    clearConfig();
    selectPermissions();
  }
  for (const id of Object.keys(answers.value)) {
    if (!next.activities.some(task => task.prompt?.questionId === id)) delete answers.value[id];
  }
  const latest = next.recentTasks[0];
  if (!latest || (visible.value && showTasks.value)) newResult.value = '';
  else if (last && !last.recentTasks.some(task => task.taskId === latest.taskId)) {
    newResult.value = mcpResultLabels[latest.state] || '已结束';
  }
}, { flush: 'sync', immediate: true });
if (!sharedObserver) {
  onMounted(refresh);
  onBeforeUnmount(observer.dispose);
}
onDeactivated(() => { deactivated = true; close(); });
onActivated(() => {
  if (deactivated) void refresh();
  deactivated = false;
});
onBeforeUnmount(close);

async function authorize(revoke = false) {
  const allowed = () => visible.value && current() && (revoke ? !busy.value && selected.value?.enabled : canAuthorize.value);
  if (!allowed()) return;
  const session = opening;
  const automatic = follow.value;
  const target = automatic ? endpoint + '?scope=follow' : endpoint;
  const requestedPermissions = permissions.value;
  // Replacing a grant rotates its credential, even when only one switch changed.
  if (selected.value.enabled) {
    const verb = revoke ? '撤销' : changed.value ? '更新' : '重置';
    const subject = automatic ? '自动跟随' : '此项目';
    const reconnect = revoke ? '' : automatic ? '自动安装的客户端可重新连接。' : '请在客户端替换配置。';
    const approved = await ui.confirm('连接将断开，旧配置立即失效。未提交的草稿将丢失。' + reconnect,
      verb + subject + '的授权？', { confirmText: '确认' + verb });
    if (!approved || session !== opening || !allowed() || !selected.value?.enabled || permissions.value !== requestedPermissions) return;
  }
  let requested = false;
  beginAction(revoke ? 'revoke' : 'generate');
  error.value = '';
  try {
    if (!revoke) {
      await desktopFiles.flush(projectId);
      if (!current() || session !== opening || store.readOnly) return;
      if (automatic && mcpWorkspace) {
        if (!await mcpWorkspace.sync()) throw new Error('未能同步当前项目，请稍后重试。');
        if (!current() || session !== opening || store.readOnly) return;
      }
    }
    clearConfig();
    requested = true;
    const result = revoke ? await api.del(target) : await api.post(target, requestedPermissions, options);
    if (!current() || session !== opening) return;
    if (automatic && !result.follow) throw new Error('无法确认自动跟随授权，请更新桌面版。');
    updateStatus(result);
    if (revoke) ui.toast(automatic ? '已撤销自动跟随授权' : '已撤销此项目的 MCP 授权');
    else {
      if (!selected.value.enabled || !result.config?.mcpServers?.corelatex) throw new Error('未收到配置，请重置后重试。');
      if (!matchesPermissions(selected.value, requestedPermissions)) {
        throw new Error('授权与所选权限不符，请更新桌面版后重新授权。');
      }
      config = JSON.stringify(result.config, null, 2);
      issued.value = true;
    }
  } catch (e) {
    if (current() && session === opening) error.value = e.message || '更新 MCP 授权失败。';
  } finally {
    if (requested && mcpWorkspace) {
      if (automatic) mcpWorkspace.notifyFollowChange();
      // A fixed grant can also keep project management available on the home page.
      void mcpWorkspace.sync();
    }
    endAction();
  }
}

async function actOnTask(task, action, answer) {
  if (busy.value || !visible.value || !showTasks.value || !current() || store.readOnly || syncError.value) return;
  const { taskId, prompt } = task;
  const active = activities.value.find(item => item.taskId === taskId);
  const cancel = action === 'cancel';
  if (cancel && active?.canCancel !== true) return;
  if (!cancel && (!prompt || prompt.questionId !== active?.prompt?.questionId || !answer?.trim())) return;
  const session = opening;
  const body = cancel ? { taskId } : { taskId, questionId: prompt.questionId, answer: answer.trim() };
  beginAction(action);
  error.value = '';
  try {
    const result = await api.post(endpoint + (cancel ? '/cancel' : '/answer'), body, options);
    if (result?.ok !== true) throw new Error('未收到操作确认，请核对最新任务状态。');
    if (prompt) delete answers.value[prompt.questionId];
    if (current() && session === opening) ui.toast(cancel ? '已停止 MCP 任务' : '已回答 MCP 提问');
  } catch (e) {
    if (current() && session === opening) error.value = e.message || (cancel ? '未能停止任务。' : '未能提交回答。');
  } finally {
    endAction();
  }
}

function review(filePath) {
  if (!current() || !visible.value || store.editingLocked || store.reviewBusy) return;
  close();
  store.requestProposalReview(filePath);
}

function navigate(filePath) {
  if (!current() || !visible.value || store.reviewBusy) return;
  close();
  store.viewMode = 'code';
  store.openFile(filePath);
}

const exampleGrant = computed(() => selected.value?.enabled ? selected.value : permissions.value);
const commandExample = computed(() => {
  const grant = exampleGrant.value;
  if (grant.manageProjects) return follow.value
    ? '用 CoreLatex 列出我的项目，打开「毕业论文」，导出已保存的项目 ZIP 并下载正式 PDF。'
    : '用 CoreLatex 打开授权的项目，下载正式 PDF，再关闭项目标签。';
  if (grant.mode === 'read') return '用 CoreLatex 检查当前论文的编译错误和引用，只给出诊断。';
  if (grant.extended) return '用 CoreLatex 只润色当前选区，保留公式和引用，编译后提交审阅。';
  return '用 CoreLatex 修复当前论文的编译错误，保留原有内容，验证后提交审阅。';
});

async function copy(kind) {
  const session = opening;
  const [text, label] = {
    config: [config, 'MCP 配置'], repository: [repository, '仓库地址'], command: [commandExample.value, '指令示例'],
  }[kind];
  if (!visible.value || !text || (kind === 'config' && !canCopy.value)) return;
  error.value = '';
  try {
    await navigator.clipboard.writeText(text);
    if (session === opening) ui.toast('已复制' + label);
  } catch {
    if (session !== opening) return;
    if (kind !== 'config') {
      error.value = '请选中' + label + '后手动复制。';
      return;
    }
    if (!canCopy.value) return;
    manualCopy.value = true;
    await nextTick();
    if (!field.value || session !== opening) return;
    field.value.value = config;
    field.value.focus();
    field.value.select();
    error.value = '已选中配置，请按 Ctrl+C 复制。';
  }
}
</script>

<template>
  <button class="mcp-trigger" type="button" aria-haspopup="dialog" :aria-expanded="visible"
    :class="{ enabled, waiting }" :title="summary" @click="open">
    <el-icon aria-hidden="true"><Connection /></el-icon>
    <span aria-live="polite">{{ trigger }}</span>
    <i v-if="enabled" class="connection-dot" :class="{ connected: connected && !syncError }" aria-hidden="true"></i>
  </button>
  <el-dialog v-model="visible" class="mcp-dialog" width="min(550px, calc(100vw - 32px))"
    append-to-body align-center destroy-on-close :close-on-click-modal="false" @close="close">
    <template #header="{ titleId, titleClass }">
      <div class="heading">
        <span :id="titleId" :class="titleClass">CoreLatex MCP</span>
        <div class="target">
          <el-icon aria-hidden="true"><FolderOpened /></el-icon>
          <strong class="project" :title="store.project?.name" :aria-label="'当前项目 ' + (store.project?.name || '')">{{ store.project?.name }}</strong>
        </div>
      </div>
    </template>
    <section class="mcp-body" aria-label="本机智能体任务和访问权限" :aria-busy="!!busy">
      <div v-if="hasTasks || showTasks" class="mcp-views" role="group" aria-label="MCP 面板">
        <button type="button" :disabled="!!busy" :aria-pressed="showTasks" @click="switchView(true)">
          任务<template v-if="waiting"> · 待回答</template><template v-else-if="activities.length"> · {{ activities.length }}</template>
        </button>
        <button type="button" :disabled="!!busy" :aria-pressed="!showTasks" @click="switchView(false)">授权与接入</button>
      </div>
      <div v-if="syncError" class="line" role="alert">{{ syncError }}<el-button size="small" :disabled="!!busy" @click="refresh">重试</el-button></div>
      <p v-if="showTasks && error" role="alert">{{ error }}</p>
      <DesktopMcpTasks v-if="showTasks" v-model:answers="answers" :activities="activities" :recent-tasks="recentTasks"
        :disabled="!!busy || !!syncError || store.readOnly" @action="actOnTask" @review="review" @navigate="navigate" />
      <div v-if="status?.follow?.lockedProjects.length" class="target locked" role="status">
        <el-icon aria-hidden="true"><Lock /></el-icon>
        <span>跟随任务已锁定</span>
        <strong>{{ status.follow.lockedProjects.join('、') }}</strong>
      </div>
      <template v-if="!showTasks">
        <DesktopMcpAccess v-model:scope="scope" v-model:mode="mode" v-model:extended="extended"
          v-model:manage-projects="manageProjects" :scopes="scopeOptions" :follow-enabled="status?.follow?.enabled"
          :read-only="store.readOnly" :disabled="!!busy || !status"
          :current-grant="changed || store.readOnly ? grantLabel(selected) : ''"
          :example-uses-projects="exampleGrant.manageProjects" :command="commandExample" :repository="repository" @copy="copy" />
        <div v-if="canCopy" class="issued">
          <strong role="status">{{ follow ? '已开启自动跟随，自动安装的客户端无需复制配置。' : '请将配置粘贴到可信客户端的 MCP 设置中。' }}</strong>
          <p>配置仅本次可复制，含私密凭据，请勿分享。</p>
          <textarea v-if="manualCopy" ref="field" aria-label="MCP 配置" rows="3" readonly autocomplete="off" spellcheck="false" />
        </div>
        <p v-if="error" role="alert">{{ error }}</p>
      </template>
    </section>
    <template #footer>
      <el-button v-if="showTasks" @click="close">关闭</el-button>
      <div v-else class="actions">
        <div v-if="selected?.enabled" class="manage-grant">
          <el-button type="danger" text :loading="busy === 'revoke'" :disabled="!!busy" @click="authorize(true)">
            {{ follow ? '撤销自动跟随' : '撤销授权' }}
          </el-button>
          <el-button v-if="!changed && !canCopy && !store.readOnly" text :disabled="!canAuthorize"
            :loading="busy === 'generate'" @click="authorize()">重置配置</el-button>
        </div>
        <div class="main-actions">
          <el-button :type="selected?.enabled && !canCopy && !changed ? 'primary' : 'default'" @click="close">关闭</el-button>
          <el-button v-if="canCopy" type="primary" :icon="CopyDocument" @click="copy('config')">复制 MCP 配置</el-button>
          <el-button v-else-if="!store.readOnly && (!selected?.enabled || changed)" type="primary"
            :disabled="!canAuthorize" :loading="busy === 'generate'" @click="authorize()">
            {{ changed ? '更新授权' : follow ? '开启自动跟随' : '授权并生成配置' }}
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style>
/* Element Plus teleports the dialog. Keep the actions in view as its content grows. */
.el-dialog.mcp-dialog { display: flex; flex-direction: column; max-height: calc(100dvh - 24px); }
.mcp-dialog > .el-dialog__header { padding-bottom: 12px; }
.mcp-dialog > .el-dialog__body {
  min-height: 0; padding-block: 14px; overflow-y: auto; overscroll-behavior: contain;
  scrollbar-width: thin; scroll-padding-block: 10px;
}
.mcp-dialog > .el-dialog__footer { padding-top: 12px; }
@media (max-height: 360px) {
  .el-dialog.mcp-dialog { overflow-y: auto; }
  .mcp-dialog > .el-dialog__body { flex: none; overflow: visible; }
}
</style>

<style scoped>
.mcp-trigger {
  display: inline-flex; align-items: center; flex: none; gap: 6px; height: 32px; padding: 0 10px;
  color: var(--fg); font-size: 12px; background: var(--desk-field, var(--glass-inset));
  border-color: var(--glass-edge); box-shadow: var(--glass-highlight); white-space: nowrap;
}
.mcp-trigger .el-icon { font-size: 15px; }
.mcp-trigger span { max-width: 13em; overflow: hidden; text-overflow: ellipsis; }
.mcp-trigger.enabled, .mcp-trigger[aria-expanded=true] { color: var(--accent); background: var(--accent-soft); }
.mcp-trigger.waiting { color: var(--warn); border-color: currentColor; }
.mcp-trigger .connection-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.mcp-trigger .connected { background: var(--success); }
.heading, .line, .actions, .target, .main-actions, .manage-grant { display: flex; align-items: center; gap: 8px; }
.heading, .line { justify-content: space-between; }
.heading { gap: 18px; }
.heading > span, .line .el-button, .target .el-icon { flex: none; }
.mcp-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; font-size: 13px; color: var(--fg); line-height: 1.5; }
.target { gap: 6px; min-width: 0; font-size: 12px; color: var(--fg-dim); }
.target .el-icon { font-size: 15px; }
.project { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.locked { color: var(--accent); background: var(--accent-soft); border-radius: 8px; padding: 7px 10px; overflow-wrap: anywhere; }
.mcp-views { display: flex; gap: 4px; border-radius: 9px; padding: 3px; background: var(--bg3); }
.mcp-views button { flex: 1; min-height: 30px; border: 0; border-radius: 7px; background: transparent; color: var(--fg-dim); font: inherit; }
.mcp-views button[aria-pressed=true] { color: var(--accent); background: var(--surface-raised, var(--bg2)); box-shadow: var(--glass-highlight); font-weight: 600; }
p { color: var(--fg-dim); margin: 0; }
.issued { background: var(--accent-soft); padding: 10px 12px; border-radius: 8px; }
.issued p { font-size: 12px; margin-top: 4px; }
.issued textarea { width: 100%; margin-top: 6px; font: 12px var(--mono); resize: vertical; }
[role=alert] { color: var(--danger); }
.actions { width: 100%; flex-wrap: wrap; justify-content: flex-end; }
.manage-grant { margin-right: auto; gap: 5px; }
.manage-grant .el-button { padding-inline: 7px; font-size: 13px; }
.main-actions { margin-left: auto; }
.actions .el-button { margin-left: 0; }
@media (max-width: 950px) { .mcp-trigger { padding: 0 6px; } .mcp-trigger .el-icon { display: none; } .mcp-trigger span { max-width: 7em; } }
@media (max-width: 510px) {
  .heading { align-items: flex-start; flex-direction: column; gap: 3px; }
  .target { max-width: 100%; }
  .actions .el-button { padding-inline: 8px; }
  .manage-grant .el-button { padding-inline: 4px; font-size: 12px; }
}
</style>
