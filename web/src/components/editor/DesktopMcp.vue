<script setup>
import { computed, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import { Connection, CopyDocument } from '@element-plus/icons-vue';
import { desktopFiles } from '#editor-files';
import { api } from '../../api.js';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { requiresManualReview } from '../../lib/changesetUtils.js';

const repository = 'https://github.com/Loong-qin/CoreLatex-MCP';
const store = useEditorStore();
const ui = useUiStore();
const { projectId, projectVersion } = store;
const endpoint = `/api/projects/${encodeURIComponent(projectId)}/desktop-mcp`;
const controller = new AbortController();
const options = { signal: controller.signal, cache: 'no-store' };
const current = () => !controller.signal.aborted && store.isCurrentProject(projectId, projectVersion);
const visible = ref(false);
const status = ref(null);
const mode = ref('read');
const busy = ref('');
const error = ref('');
const syncError = ref('');
const issued = ref(false);
const manualCopy = ref(false);
const field = ref(null);
const stateLabel = computed(() => {
  if (!status.value) return syncError.value ? '状态未知' : '正在读取…';
  if (!status.value.enabled) return '未授权';
  const permission = status.value.mode === 'repair' ? '修复' : '只读';
  return permission + (status.value.active ? ' · 已连接' : ' · 已授权，等待连接');
});

// The private configuration belongs only to this opening of the dialog.
// Keep it out of the project store, cached status and rendered markup.
let config = '';
let opening = 0;
let request = 0;
let timer;
let reviewedRevision;

function clearConfig() {
  config = '';
  if (field.value) field.value.value = '';
  manualCopy.value = issued.value = false;
}
function close() {
  ++opening;
  visible.value = false;
  clearConfig();
}
function open() {
  mode.value = status.value?.mode || 'read';
  visible.value = true;
  error.value = '';
  if (syncError.value) void refresh();
}
function updateStatus({ enabled, mode: permission, active, revision }) {
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(revision) ||
      (enabled && !['read', 'repair'].includes(permission))) throw new Error('无法确认 MCP 授权状态。');
  if (permission !== status.value?.mode || !enabled) {
    clearConfig();
    mode.value = permission || 'read';
  }
  status.value = { enabled, mode: permission, active, revision };
  syncError.value = '';
}
function schedule() {
  clearTimeout(timer);
  if (current() && (status.value?.enabled || syncError.value)) {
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
    if (reviewedRevision === undefined && !result.enabled) reviewedRevision = result.revision;
    if (reviewedRevision !== result.revision) {
      // A busy review or a superseded list read returns false. Retry on the
      // next poll instead of losing a notification or overwriting local work.
      if (!await store.loadPendingChangesets() || !current() || seq !== request) return;
      // A package-only repair can publish a new project PDF without creating
      // a proposal. Read the completed build, never start a second compile.
      if (result.enabled && result.revision > 0) void store.loadPublishedPdf({ refresh: true });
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
onDeactivated(close);
onBeforeUnmount(() => {
  controller.abort();
  clearTimeout(timer);
  close();
});

async function authorize(revoke = false) {
  if (busy.value || !visible.value || !current() || !status.value || (!revoke && store.readOnly)) return;
  const session = opening;
  ++request;
  clearTimeout(timer);
  busy.value = revoke ? 'revoke' : 'generate';
  error.value = '';
  try {
    if (!revoke) {
      await desktopFiles.flush(projectId);
      if (!current() || session !== opening || store.readOnly) return;
    }
    clearConfig();
    const result = revoke ? await api.del(endpoint) : await api.post(endpoint, { mode: mode.value }, options);
    if (!current()) return;
    updateStatus(result);
    if (session !== opening) return;
    if (revoke) ui.toast('已撤销此项目的 MCP 授权');
    else {
      if (!result.enabled || !result.config?.mcpServers?.corelatex) throw new Error('未收到配置，请重置后重试。');
      config = JSON.stringify(result.config, null, 2);
      issued.value = true;
    }
  } catch (e) {
    if (current() && session === opening) error.value = e.message || '更新 MCP 授权失败。';
  } finally {
    busy.value = '';
    // Read back after ambiguous failures. Never retry a key rotation.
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
    if (!isConfig) { error.value = '请选中仓库地址后手动复制。'; return; }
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
    :class="{ enabled: status?.enabled }" :title="'官方 MCP 插件 · ' + stateLabel" @click="open">
    <el-icon aria-hidden="true"><Connection /></el-icon><span>MCP 插件</span>
    <i v-if="status?.enabled" :class="{ connected: status.active }" aria-hidden="true"></i>
  </button>
  <el-dialog v-model="visible" title="CoreLatex MCP 插件" width="min(510px, calc(100vw - 32px))"
    append-to-body align-center destroy-on-close :close-on-click-modal="false" @close="close">
    <section class="mcp-body" aria-label="本机智能体访问权限" :aria-busy="!!busy">
      <div class="line">
        <strong class="project" :title="store.project?.name">{{ store.project?.name }}</strong>
        <el-tag :type="status?.active ? 'success' : status?.enabled ? 'primary' : 'info'" role="status">{{ stateLabel }}</el-tag>
      </div>
      <p>仅授权本机智能体访问此项目。切换项目或重启应用后授权仍有效，每个项目需单独配置。</p>
      <p>可读取普通项目文件、已启用的风格和项目记忆，按需查看试编译生成的 PDF 页面。外部智能体可能将这些内容发送给它使用的模型服务。</p>
      <fieldset v-if="!store.readOnly" :disabled="!!busy || !status">
        <legend>授权模式</legend>
        <label>
          <input v-model="mode" type="radio" value="read" />
          <span><strong>只读</strong>读取项目并试编译。</span>
        </label>
        <label>
          <input v-model="mode" type="radio" value="repair" />
          <span><strong>修复</strong>修改草稿并自动试编译，可自动补装缺失宏包。同一年份的 TeX Live 项目共享这些宏包。</span>
        </label>
      </fieldset>
      <p v-else>当前项目为只读状态，无法生成新配置。</p>
      <p v-if="mode === 'repair' || status?.mode === 'repair'">提案会出现在「合并更改」，由你审核并应用后才写入项目。</p>
      <div class="repo">
        <div class="line">
          <strong>官方插件与接入说明</strong>
          <el-button size="small" text :icon="CopyDocument" @click="copy(false)">复制地址</el-button>
        </div>
        <code>{{ repository }}</code>
      </div>
      <div v-if="issued && mode === status.mode" class="issued">
        <strong role="status">配置已生成，请粘贴到可信智能体的 MCP 设置中。</strong>
        <p>配置含私密凭据，仅本次弹窗可复制。请勿公开分享。</p>
        <textarea v-if="manualCopy" ref="field" aria-label="MCP 配置" rows="3" readonly autocomplete="off" spellcheck="false" />
      </div>
      <p v-else-if="status?.enabled">重置将使旧配置立即失效。请在本次弹窗中复制含私密凭据的新配置。</p>
      <p v-else-if="!store.readOnly">配置含私密凭据，生成后仅本次弹窗可复制。</p>
      <div v-if="syncError" class="line" role="alert">{{ syncError }}<el-button size="small" :disabled="!!busy" @click="refresh">重试</el-button></div>
      <p v-if="error" role="alert">{{ error }}</p>
    </section>
    <template #footer>
      <div class="actions">
        <el-button v-if="status?.enabled" class="revoke" type="danger" text :loading="busy === 'revoke'"
          :disabled="!!busy" @click="authorize(true)">撤销授权</el-button>
        <el-button @click="close">关闭</el-button>
        <el-button v-if="issued && mode === status.mode" type="primary" :icon="CopyDocument" @click="copy(true)">复制 MCP 配置</el-button>
        <el-button v-else-if="!store.readOnly" type="primary" :disabled="!!busy || !status || !!syncError"
          :loading="busy === 'generate'" @click="authorize()">{{ status?.enabled ? '重置配置' : '授权并生成配置' }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.mcp-trigger {
  display: inline-flex; align-items: center; flex: none; gap: 6px; height: 32px; padding: 0 10px;
  color: var(--fg); font-size: 12px; background: var(--desk-field, var(--glass-inset));
  border-color: var(--glass-edge); box-shadow: var(--glass-highlight); white-space: nowrap;
}
.mcp-trigger .el-icon { font-size: 15px; }
.mcp-trigger.enabled, .mcp-trigger[aria-expanded=true] { color: var(--accent); background: var(--accent-soft); }
.mcp-trigger i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.mcp-trigger .connected { background: var(--success); }
.mcp-body { display: grid; gap: 10px; max-height: calc(100dvh - 185px); overflow-y: auto; padding-bottom: 16px; font-size: 13px; color: var(--fg); line-height: 1.55; }
.line, .actions { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.project { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.line .el-tag, .line .el-button { flex: none; }
p { color: var(--fg-dim); margin: 0; }
fieldset { margin: 0; padding: 0; min-width: 0; border: 0; }
legend { font-weight: 600; padding: 0; }
label { display: flex; align-items: start; gap: 8px; margin-top: 6px; padding: 9px 10px; cursor: pointer; border: 1px solid var(--border); border-radius: 9px; }
label:has(:checked) { background: var(--accent-soft); border-color: var(--accent); }
label strong { margin-right: 9px; }
label input { margin: 3px 0 0; accent-color: var(--accent); flex: none; }
.repo code { font: 12px var(--mono); user-select: all; color: var(--fg-dim); }
.issued { background: var(--accent-soft); padding: 10px 12px; border-radius: 8px; }
.issued textarea { width: 100%; margin-top: 6px; font: 12px var(--mono); }
[role=alert] { color: var(--danger); }
.actions { width: 100%; flex-wrap: wrap; justify-content: flex-end; }
.actions .el-button { margin-left: 0; }
.revoke { margin-right: auto; }
@media (max-width: 950px) { .mcp-trigger { padding: 0 6px; } .mcp-trigger .el-icon { display: none; } }
</style>
