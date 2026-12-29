<script setup>
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { ArrowRight, Connection, CopyDocument, Lock, Warning } from '@element-plus/icons-vue';
import { desktopFiles } from '#editor-files';
import { api } from '../../api.js';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { requiresManualReview } from '../../lib/changesetUtils.js';
import { useWorkspaceContext } from '../../lib/projectContext.js';
import AgentQuestionCard from './AgentQuestionCard.vue';

const repository = 'https://github.com/Loong-qin/CoreLatex-MCP';
const store = useEditorStore();
const ui = useUiStore();
const mcpWorkspace = useWorkspaceContext()?.mcp;
const { projectId, projectVersion } = store;
const endpoint = `/api/projects/${encodeURIComponent(projectId)}/desktop-mcp`;
const controller = new AbortController();
const options = { signal: controller.signal, cache: 'no-store' };
const current = () => !controller.signal.aborted && store.isCurrentProject(projectId, projectVersion);
const visible = ref(false);
const status = ref(null);
const scopes = [{ id: 'follow', name: '自动跟随' }, { id: 'project', name: '仅此项目' }];
const scope = ref('follow');
const follow = computed(() => scope.value === 'follow');
const selected = computed(() => status.value?.[scope.value]);
const enabled = computed(() => status.value?.follow?.enabled || status.value?.project.enabled);
const connected = computed(() => status.value?.follow?.active || status.value?.project.active);
const mode = ref('read');
const extended = ref(false);
const activities = computed(() => status.value?.activities || []);
const waiting = computed(() => activities.value.some(task => task.prompt));
const answers = ref({});
const busy = ref('');
const error = ref('');
const syncError = ref('');
const issued = ref(false);
const canCopy = computed(() => issued.value && mode.value === selected.value?.mode && extended.value === selected.value?.extended);
const manualCopy = ref(false);
const field = ref(null);
const help = ref(null);
watch(() => current() && !syncError.value && !['generate', 'revoke'].includes(busy.value) &&
  !!(status.value?.project.extended || status.value?.follow?.extended), (allowed, _, onCleanup) => {
  const readers = mcpWorkspace?.editorReaders;
  if (!allowed || !readers) return;
  readers.add(store);
  onCleanup(() => readers.delete(store));
}, { flush: 'sync' });
function stateLabel(id) {
  if (!status.value) return syncError.value ? '状态未知' : '正在读取…';
  const grant = status.value[id];
  if (!grant) return '当前版本不支持';
  if (!grant.enabled) return '未授权';
  return (grant.mode === 'repair' ? '修复' : '只读') + (grant.extended ? ' · 完整工具' : '') + (grant.active ? ' · 已连接' : ' · 已授权');
}
const summary = computed(() => [
  ...activities.value.map(task => task.prompt ? 'MCP 等待回答' : task.summary),
  ...scopes.map(({ id, name }) => name + ' · ' + stateLabel(id)),
].join('\n'));

// The private configuration belongs only to this opening of the dialog.
// Keep it out of the project store, cached status and rendered markup.
let config = '';
let opening = 0;
let request = 0;
let timer;
let reviewedRevision;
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
}
watch(scope, () => {
  ++opening;
  clearConfig();
  error.value = '';
  selectPermissions();
}, { flush: 'sync' });
watch([mode, extended], () => {
  if (manualCopy.value) {
    hideManualCopy();
    error.value = '';
  }
}, { flush: 'sync' });
function open() {
  selectPermissions();
  visible.value = true;
  error.value = '';
  void refresh();
}
function readGrant({ enabled, mode, active, extended = false }) {
  if (typeof enabled !== 'boolean' || typeof active !== 'boolean' || typeof extended !== 'boolean' ||
      (enabled && !['read', 'repair'].includes(mode))) throw new Error('无法确认 MCP 授权状态。');
  return { enabled, mode: enabled ? mode : null, active, extended: enabled && extended };
}
function updateStatus(result) {
  const { revision, follow, activities = [] } = result;
  if (!Number.isSafeInteger(revision) || !Array.isArray(activities)) throw new Error('无法确认 MCP 授权状态。');
  const lockedProjects = follow?.lockedProjects ?? [];
  if (!Array.isArray(lockedProjects) || lockedProjects.some(name => typeof name !== 'string')) {
    throw new Error('无法确认 MCP 任务锁定的项目。');
  }
  const previous = selected.value;
  status.value = {
    revision, activities,
    project: readGrant(result),
    follow: follow ? { ...readGrant(follow), lockedProjects } : null,
  };
  // A desktop service predating automatic switching only understands the
  // per-project endpoint. Never send it a follow request as a fallback.
  if (!follow) scope.value = 'project';
  if (selected.value.mode !== previous?.mode || selected.value.enabled !== previous?.enabled ||
      selected.value.extended !== previous?.extended) {
    clearConfig();
    selectPermissions();
  }
  if (waiting.value) mcpWorkspace?.awaitingAnswer?.add(projectId);
  else mcpWorkspace?.awaitingAnswer?.delete(projectId);
  for (const id of Object.keys(answers.value)) {
    if (!activities.some(task => task.prompt?.questionId === id)) delete answers.value[id];
  }
  syncError.value = '';
}
function schedule() {
  clearTimeout(timer);
  if (current() && (enabled.value || syncError.value || reviewedRevision !== status.value?.revision)) {
    timer = setTimeout(refresh, syncError.value ? 5000 : 2500);
  }
}
async function refresh() {
  if (busy.value || !current()) return;
  clearTimeout(timer);
  const seq = ++request;
  try {
    const result = await api.get(endpoint, options);
    if (!current() || seq !== request) return;
    updateStatus(result);
    if (reviewedRevision === undefined && !enabled.value && result.revision === 0) reviewedRevision = 0;
    if (reviewedRevision !== result.revision) {
      // A busy review or a superseded list read returns false. Retry on the
      // next poll instead of losing a notification or overwriting local work.
      if (!await store.loadPendingChangesets() || !current() || seq !== request) return;
      // A package-only repair can publish a new project PDF without creating
      // a proposal. Read the completed build, never start a second compile.
      if (result.revision > 0) void store.loadPublishedPdf({ refresh: true });
      reviewedRevision = result.revision;
      if (store.pendingChangesets.some(requiresManualReview)) store.lastSubmittedProposalSeq++;
    }
  } catch (e) {
    if (current() && seq === request) syncError.value = e.message || '读取 MCP 状态失败。';
  } finally {
    if (seq === request) schedule();
  }
}
onMounted(refresh);
mcpWorkspace?.onFollowChange(refresh);
// Keep observing background tasks. In particular, a task started in A can
// publish a proposal there while B is selected. A cached disabled tab must
// also re-read a follow grant created elsewhere when it is brought back.
onDeactivated(() => { deactivated = true; close(); });
onActivated(() => {
  if (deactivated) void refresh();
  deactivated = false;
});
onBeforeUnmount(() => {
  controller.abort();
  mcpWorkspace?.awaitingAnswer?.delete(projectId);
  clearTimeout(timer);
  close();
});

async function authorize(revoke = false) {
  if (busy.value || !visible.value || !current() || !selected.value || (!revoke && (store.readOnly || syncError.value))) return;
  const session = opening;
  const automatic = follow.value;
  const target = automatic ? endpoint + '?scope=follow' : endpoint;
  let updatingFollow = false;
  ++request;
  clearTimeout(timer);
  busy.value = revoke ? 'revoke' : 'generate';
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
    updatingFollow = automatic;
    const permissions = { mode: mode.value, ...(extended.value && { extended: true }) };
    const result = revoke ? await api.del(target) : await api.post(target, permissions, options);
    if (!current() || session !== opening) return;
    if (automatic && !result.follow) throw new Error('无法确认自动跟随授权，请更新桌面版。');
    updateStatus(result);
    if (revoke) ui.toast(automatic ? '已撤销自动跟随授权' : '已撤销此项目的 MCP 授权');
    else {
      if (!selected.value.enabled || !result.config?.mcpServers?.corelatex) throw new Error('未收到配置，请重置后重试。');
      if (selected.value.mode !== permissions.mode || selected.value.extended !== !!permissions.extended) {
        throw new Error('授权与所选权限不符，请更新桌面版后重新授权。');
      }
      config = JSON.stringify(result.config, null, 2);
      issued.value = true;
    }
  } catch (e) {
    if (current() && session === opening) error.value = e.message || '更新 MCP 授权失败。';
  } finally {
    if (updatingFollow) mcpWorkspace?.notifyFollowChange();
    busy.value = '';
    // Read back after ambiguous failures. Never retry a key rotation.
    if (current()) void refresh();
  }
}

async function answerTask(task, answer) {
  if (busy.value || !visible.value || !current() || store.readOnly || !answer?.trim()) return;
  const session = opening;
  const { taskId, prompt: { questionId } } = task;
  ++request;
  clearTimeout(timer);
  busy.value = 'answer';
  error.value = '';
  try {
    await api.post(endpoint + '/answer', { taskId, questionId, answer: answer.trim() }, options);
    delete answers.value[questionId];
    if (current() && session === opening) ui.toast('已回答 MCP 提问');
  } catch (e) {
    if (current() && session === opening) error.value = e.message || '未能提交回答。';
  } finally {
    busy.value = '';
    if (current()) void refresh();
  }
}

async function copy(isConfig) {
  const session = opening;
  if (!visible.value || (isConfig && !config)) return;
  error.value = '';
  try {
    await navigator.clipboard.writeText(isConfig ? config : repository);
    if (session === opening) ui.toast(isConfig ? '已复制 MCP 配置' : '已复制仓库地址');
  } catch {
    if (session !== opening) return;
    if (!isConfig) {
      if (help.value) help.value.open = true;
      error.value = '请选中仓库地址后手动复制。';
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
    <span aria-live="polite">{{ waiting ? 'MCP · 待回答' : activities.length ? 'MCP · ' + activities[0].summary : 'MCP 插件' }}</span>
    <i v-if="enabled" class="connection-dot" :class="{ connected }" aria-hidden="true"></i>
  </button>
  <el-dialog v-model="visible" class="mcp-dialog" width="min(550px, calc(100vw - 32px))"
    append-to-body align-center destroy-on-close :close-on-click-modal="false" @close="close">
    <template #header="{ titleId, titleClass }">
      <div class="heading">
        <span :id="titleId" :class="titleClass">CoreLatex MCP 插件</span>
        <div class="target">
          <span>当前项目</span>
          <strong class="project" :title="store.project?.name">{{ store.project?.name }}</strong>
        </div>
      </div>
    </template>
    <section class="mcp-body" aria-label="本机智能体访问权限" :aria-busy="!!busy">
      <section v-for="task in activities" :key="task.taskId" class="mcp-task" aria-label="MCP 任务">
        <p v-if="task.summary" role="status">{{ task.summary }}</p>
        <form v-if="task.prompt" @submit.prevent="answerTask(task, answers[task.prompt.questionId])">
          <AgentQuestionCard :question="task.prompt" :disabled="!!busy || store.readOnly" @answer="answerTask(task, $event)" />
          <div class="line">
            <textarea v-model="answers[task.prompt.questionId]" rows="2" aria-label="回答 MCP 提问"
              placeholder="输入你的回答…" maxlength="8000" :disabled="!!busy || store.readOnly" />
            <el-button native-type="submit" type="primary" :disabled="!!busy || store.readOnly || !answers[task.prompt.questionId]?.trim()">回答</el-button>
          </div>
        </form>
      </section>
      <div v-if="status?.follow?.lockedProjects.length" class="target locked" role="status">
        <el-icon aria-hidden="true"><Lock /></el-icon>
        <span>跟随任务已锁定</span>
        <strong>{{ status.follow.lockedProjects.join('、') }}</strong>
      </div>
      <fieldset :disabled="!!busy || !status">
        <legend>授权范围</legend>
        <div class="choices">
          <label v-for="{ id, name } in scopes" :key="id">
            <input v-model="scope" type="radio" name="mcp-scope" :value="id" :disabled="!status?.[id]" />
            <span>
              <strong>{{ name }}</strong>
              <small role="status" :class="{ online: status?.[id]?.active }">{{ stateLabel(id) }}</small>
            </span>
          </label>
        </div>
        <p v-if="follow">同一 Windows 账户下的本机客户端可访问所有已打开的项目。切换标签只影响新任务。</p>
        <p v-else>此配置只访问当前项目，切换标签不影响连接。<template v-if="status?.follow?.enabled">自动跟随仍有效，需单独撤销。</template></p>
      </fieldset>
      <fieldset v-if="!store.readOnly" :disabled="!!busy || !status">
        <legend>授权模式</legend>
        <div class="choices">
          <label>
            <input v-model="mode" type="radio" name="mcp-mode" value="read" />
            <span><strong>只读</strong><small>读取项目、试编译</small></span>
          </label>
          <label>
            <input v-model="mode" type="radio" name="mcp-mode" value="repair" />
            <span><strong>修复</strong><small>修改草稿、自动补装缺失宏包</small></span>
          </label>
        </div>
        <label class="extended">
          <input v-model="extended" type="checkbox" name="mcp-extended" />
          <span><strong>完整工具</strong><small>{{ mode === 'repair' ? '可导入本机 PDF 和图片，按设置使用工作区、记忆和联网。' : '按系统设置使用工作区、记忆、技能与联网。' }}</small></span>
        </label>
      </fieldset>
      <p v-else>当前项目只读，无法生成新配置。</p>
      <p v-if="extended || selected?.extended" class="tool-notice">
        完整工具可按需读取当前源码选区和未保存的上下文。
        <template v-if="(extended && mode === 'repair') || (selected?.extended && selected.mode === 'repair')">修复可直接修改工作区和记忆、安装依赖，脚本受系统设置限制。</template>内置协作会消耗已配置模型的额度。
      </p>
      <p v-if="mode === 'repair' || selected?.mode === 'repair'" class="review">
        在「合并更改」中逐条审阅，只写入你保留的修改。使用同一年份 TeX Live 的项目共享宏包。
      </p>
      <p class="privacy">重启后授权仍有效。智能体可能向模型服务发送项目文件、风格、记忆和 PDF 预览。</p>
      <div class="setup">
        <details ref="help">
          <summary><el-icon aria-hidden="true"><ArrowRight /></el-icon>官方插件与接入说明</summary>
          <code>{{ repository }}</code>
          <template v-if="follow">
            <p>可让智能体按仓库 README 自动安装，无需复制配置。</p>
            <p>新任务默认使用当前项目，也可按名称指定其他已打开的项目。任务完成或放弃后解除锁定。</p>
          </template>
          <p v-else>生成配置后，粘贴到可信客户端的 MCP 设置中。两种授权可分别重置或撤销。</p>
        </details>
        <el-button size="small" text :icon="CopyDocument" title="复制官方插件仓库地址" @click="copy(false)">复制地址</el-button>
      </div>
      <div v-if="canCopy" class="issued">
        <strong role="status">{{ follow ? '已开启自动跟随。自动安装的客户端无需复制配置。' : '已生成配置，请粘贴到可信客户端的 MCP 设置中。' }}</strong>
        <p>配置含私密凭据，请勿发到聊天中。关闭弹窗或切换范围后无法再次复制。</p>
        <textarea v-if="manualCopy" ref="field" aria-label="MCP 配置" rows="3" readonly autocomplete="off" spellcheck="false" />
      </div>
      <p v-else-if="!follow && !store.readOnly && !selected?.enabled">配置含私密凭据，仅生成时可复制。</p>
      <div v-if="syncError" class="line" role="alert">{{ syncError }}<el-button size="small" :disabled="!!busy" @click="refresh">重试</el-button></div>
      <p v-if="error" role="alert">{{ error }}</p>
    </section>
    <template #footer>
      <p v-if="selected?.enabled" class="warning">
        <el-icon aria-hidden="true"><Warning /></el-icon>
        <span>{{ canCopy || store.readOnly ? '撤销' : '重置或撤销' }}会断开连接，旧配置立即失效，未提交的草稿将丢失。<template v-if="follow && !canCopy && !store.readOnly">自动安装的客户端重置后可重连。</template></span>
      </p>
      <div class="actions">
        <el-button v-if="selected?.enabled" class="revoke" type="danger" text :loading="busy === 'revoke'"
          :disabled="!!busy" @click="authorize(true)">{{ follow ? '撤销自动跟随' : '撤销授权' }}</el-button>
        <el-button @click="close">关闭</el-button>
        <el-button v-if="canCopy" :type="follow ? 'default' : 'primary'" :icon="CopyDocument" @click="copy(true)">复制 MCP 配置</el-button>
        <el-button v-else-if="!store.readOnly" type="primary" :disabled="!!busy || !selected || !!syncError"
          :loading="busy === 'generate'" @click="authorize()">{{ selected?.enabled ? '重置配置' : follow ? '开启自动跟随' : '授权并生成配置' }}</el-button>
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
.heading, .line, .actions { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.heading { gap: 16px; }
.heading > span { flex: none; }
.mcp-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; font-size: 13px; color: var(--fg); line-height: 1.5; }
.target { display: flex; align-items: baseline; gap: 7px; min-width: 0; font-size: 13px; }
.target span { flex: none; color: var(--fg-dim); }
.project { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.locked { color: var(--accent); background: var(--accent-soft); border-radius: 8px; padding: 7px 10px; overflow-wrap: anywhere; }
.locked .el-icon, .warning .el-icon { flex: none; align-self: flex-start; margin-top: 3px; }
.line .el-button { flex: none; }
.mcp-task { display: grid; gap: 6px; overflow-wrap: anywhere; }
.mcp-task p { color: var(--fg); }
.mcp-task .question-card { margin-inline: 0; }
.mcp-task textarea { flex: 1; min-width: 0; padding: 6px 8px; font: inherit; resize: vertical; }
p { color: var(--fg-dim); margin: 0; }
fieldset { margin: 0; padding: 0; min-width: 0; border: 0; }
legend { font-weight: 600; padding: 0; }
fieldset p, .review, .tool-notice { font-size: 12px; }
fieldset p { margin-top: 6px; }
.review, .tool-notice { margin-top: -6px; }
.choices { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 6px; }
.extended { margin-top: 8px; }
label { display: flex; align-items: center; gap: 8px; padding: 9px 10px; cursor: pointer; border: 1px solid var(--border); border-radius: 8px; }
label:hover:has(:enabled) { border-color: var(--accent); }
label:has(:checked) { background: var(--accent-soft); border-color: var(--accent); }
label:has(:focus-visible) { box-shadow: inset 0 0 0 1px var(--accent); }
label:has(:disabled) { cursor: default; }
label span { display: flex; align-items: center; flex: 1; gap: 6px; min-width: 0; }
.choices span { flex-wrap: wrap; row-gap: 0; }
label strong { flex: none; }
label small { display: block; font-size: 12px; color: var(--fg-dim); }
label small[role=status] { margin-left: auto; }
label small.online { color: color-mix(in srgb, var(--success) 76%, var(--fg)); font-weight: 600; }
label input { margin: 0; accent-color: var(--accent); flex: none; }
.privacy { font-size: 12px; padding-top: 10px; border-top: 1px solid var(--border); }
.setup { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; }
.setup details { grid-area: 1 / 1 / 2 / -1; }
.setup .el-button { grid-area: 1 / 2; color: var(--accent); }
summary { display: flex; align-items: center; gap: 6px; width: fit-content; max-width: calc(100% - 95px); min-height: 24px; cursor: pointer; list-style: none; font-weight: 550; }
summary:hover, details[open] summary { color: var(--accent); }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
summary .el-icon { font-size: 11px; }
details[open] summary .el-icon { transform: rotate(90deg); }
details code { display: block; margin-top: 6px; font: 12px var(--mono); user-select: all; overflow-wrap: anywhere; }
details p { margin-top: 4px; font-size: 12px; }
.issued { background: var(--accent-soft); padding: 10px 12px; border-radius: 8px; }
.issued p { font-size: 12px; margin-top: 4px; }
.issued textarea { width: 100%; margin-top: 6px; font: 12px var(--mono); resize: vertical; }
[role=alert] { color: var(--danger); }
.warning { display: flex; gap: 6px; width: 100%; text-align: left; text-wrap: balance; font-size: 12px; line-height: 1.5; }
.warning .el-icon { color: var(--warn); }
.actions { width: 100%; flex-wrap: wrap; justify-content: flex-end; }
.actions .el-button { margin-left: 0; }
.revoke { margin-right: auto; }
@media (max-width: 950px) { .mcp-trigger { padding: 0 6px; } .mcp-trigger .el-icon { display: none; } .mcp-trigger span { max-width: 7em; } }
@media (max-width: 510px) {
  .heading { align-items: flex-start; flex-direction: column; gap: 3px; }
  .target { max-width: 100%; }
  label { align-items: flex-start; }
  label input { margin-top: 3px; }
  label span { display: block; }
  .actions .el-button { padding-inline: 9px; }
}
@media (max-width: 365px) { .choices { grid-template-columns: minmax(0, 1fr); } }
</style>
