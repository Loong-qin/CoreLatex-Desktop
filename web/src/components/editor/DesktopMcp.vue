<script setup>
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { Connection, CopyDocument } from '@element-plus/icons-vue';
import { desktopFiles } from '#editor-files';
import { api } from '../../api.js';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { requiresManualReview } from '../../lib/changesetUtils.js';
import { useWorkspaceContext } from '../../lib/projectContext.js';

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
const busy = ref('');
const error = ref('');
const syncError = ref('');
const issued = ref(false);
const manualCopy = ref(false);
const field = ref(null);
function stateLabel(id) {
  if (!status.value) return syncError.value ? '状态未知' : '正在读取…';
  const grant = status.value[id];
  if (!grant) return '当前版本不支持';
  if (!grant.enabled) return '未授权';
  return (grant.mode === 'repair' ? '修复' : '只读') + (grant.active ? ' · 已连接' : ' · 已授权');
}
const summary = computed(() => scopes.map(({ id, name }) => name + ' · ' + stateLabel(id)).join('\n'));

// The private configuration belongs only to this opening of the dialog.
// Keep it out of the project store, cached status and rendered markup.
let config = '';
let opening = 0;
let request = 0;
let timer;
let reviewedRevision;
let deactivated = false;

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
watch(scope, () => {
  ++opening;
  clearConfig();
  error.value = '';
  mode.value = selected.value?.mode || 'read';
}, { flush: 'sync' });
function open() {
  mode.value = selected.value?.mode || 'read';
  visible.value = true;
  error.value = '';
  void refresh();
}
function readGrant({ enabled, mode, active }) {
  if (typeof enabled !== 'boolean' || typeof active !== 'boolean' ||
      (enabled && !['read', 'repair'].includes(mode))) throw new Error('无法确认 MCP 授权状态。');
  return { enabled, mode: enabled ? mode : null, active };
}
function updateStatus(result) {
  const { revision, follow } = result;
  if (!Number.isSafeInteger(revision)) throw new Error('无法确认 MCP 授权状态。');
  const lockedProjects = follow?.lockedProjects ?? [];
  if (!Array.isArray(lockedProjects) || lockedProjects.some(name => typeof name !== 'string')) {
    throw new Error('无法确认 MCP 任务锁定的项目。');
  }
  const previous = selected.value;
  status.value = {
    revision,
    project: readGrant(result),
    follow: follow ? { ...readGrant(follow), lockedProjects } : null,
  };
  // A desktop service predating automatic switching only understands the
  // per-project endpoint. Never send it a follow request as a fallback.
  if (!follow) scope.value = 'project';
  if (selected.value.mode !== previous?.mode || selected.value.enabled !== previous?.enabled) {
    clearConfig();
    mode.value = selected.value.mode || 'read';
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
    const result = revoke ? await api.del(target) : await api.post(target, { mode: mode.value }, options);
    if (!current() || session !== opening) return;
    if (automatic && !result.follow) throw new Error('无法确认自动跟随授权，请更新桌面版。');
    updateStatus(result);
    if (revoke) ui.toast(automatic ? '已撤销自动跟随授权' : '已撤销此项目的 MCP 授权');
    else {
      if (!selected.value.enabled || !result.config?.mcpServers?.corelatex) throw new Error('未收到配置，请重置后重试。');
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
    :class="{ enabled }" :title="summary" @click="open">
    <el-icon aria-hidden="true"><Connection /></el-icon><span>MCP 插件</span>
    <i v-if="enabled" :class="{ connected }" aria-hidden="true"></i>
  </button>
  <el-dialog v-model="visible" title="CoreLatex MCP 插件" width="min(550px, calc(100vw - 32px))"
    append-to-body align-center destroy-on-close :close-on-click-modal="false" @close="close">
    <section class="mcp-body" aria-label="本机智能体访问权限" :aria-busy="!!busy">
      <div class="target">
        <span>当前项目</span>
        <strong class="project" :title="store.project?.name">{{ store.project?.name }}</strong>
      </div>
      <div v-if="status?.follow?.lockedProjects.length" class="target locked" role="status">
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
      </fieldset>
      <p v-if="follow">授权后，同一 Windows 账户下的本机 MCP 客户端可访问已打开的项目。新任务默认使用当前项目，也可按名称指定其他已打开的项目。切换标签时，任务仍锁定原项目，直到完成或放弃。</p>
      <p v-else>这份配置只允许访问当前项目，切换标签后仍指向此项目。两个范围可独立授权、重置和撤销。</p>
      <fieldset v-if="!store.readOnly" :disabled="!!busy || !status">
        <legend>授权模式</legend>
        <div class="choices">
          <label>
            <input v-model="mode" type="radio" name="mcp-mode" value="read" />
            <span><strong>只读</strong><small>读取项目并试编译</small></span>
          </label>
          <label>
            <input v-model="mode" type="radio" name="mcp-mode" value="repair" />
            <span><strong>修复</strong><small>还可修改草稿、自动补装缺失宏包</small></span>
          </label>
        </div>
      </fieldset>
      <p v-else>当前项目为只读状态，无法生成新配置。</p>
      <p v-if="mode === 'repair' || selected?.mode === 'repair'">草稿经你在「合并更改」中审核并应用后才会写入项目。使用同一年份 TeX Live 的项目共享已安装的宏包。</p>
      <p>授权在重启后仍有效。智能体可能将项目文件、已启用的风格、项目记忆和 PDF 预览发送给它使用的模型服务。</p>
      <div class="repo">
        <div class="line">
          <strong>官方插件与接入说明</strong>
          <el-button size="small" text :icon="CopyDocument" @click="copy(false)">复制地址</el-button>
        </div>
        <code>{{ repository }}</code>
        <p v-if="follow">可让智能体按 README 自动安装。你只需在桌面端授权一次，无需复制配置。</p>
      </div>
      <div v-if="issued && mode === selected?.mode" class="issued">
        <strong role="status">{{ follow ? '已开启自动跟随。自动安装的客户端可直接发起任务。' : '已生成此项目的配置，请粘贴到可信客户端的 MCP 设置中。' }}</strong>
        <p>{{ follow ? '如需手动接入，可复制 MCP 配置。' : '' }}配置含私密凭据，切换范围或关闭后无法再复制。请勿粘贴到聊天中。</p>
        <textarea v-if="manualCopy" ref="field" aria-label="MCP 配置" rows="3" readonly autocomplete="off" spellcheck="false" />
      </div>
      <p v-else-if="selected?.enabled && follow">重置或撤销会断开跟随连接，未提交的草稿将丢失，旧的手动配置立即失效。自动安装的客户端在重置后可重新连接，撤销后无法连接。</p>
      <p v-else-if="selected?.enabled">重置会使此项目的旧配置立即失效。自动跟随和其他项目的授权不受影响。</p>
      <p v-else-if="!follow && !store.readOnly">配置含私密凭据，生成后仅本次弹窗可复制。</p>
      <div v-if="syncError" class="line" role="alert">{{ syncError }}<el-button size="small" :disabled="!!busy" @click="refresh">重试</el-button></div>
      <p v-if="error" role="alert">{{ error }}</p>
    </section>
    <template #footer>
      <div class="actions">
        <el-button v-if="selected?.enabled" class="revoke" type="danger" text :loading="busy === 'revoke'"
          :disabled="!!busy" @click="authorize(true)">{{ follow ? '撤销自动跟随' : '撤销授权' }}</el-button>
        <el-button @click="close">关闭</el-button>
        <el-button v-if="issued && mode === selected?.mode" :type="follow ? 'default' : 'primary'" :icon="CopyDocument" @click="copy(true)">复制 MCP 配置</el-button>
        <el-button v-else-if="!store.readOnly" type="primary" :disabled="!!busy || !selected || !!syncError"
          :loading="busy === 'generate'" @click="authorize()">{{ selected?.enabled ? '重置配置' : follow ? '开启自动跟随' : '授权并生成配置' }}</el-button>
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
.mcp-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; max-height: calc(100dvh - 185px); overflow-y: auto; padding-bottom: 16px; font-size: 13px; color: var(--fg); line-height: 1.55; }
.line, .actions { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.target { display: flex; align-items: baseline; gap: 10px; }
.target span { flex: none; color: var(--fg-dim); }
.project { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.locked { color: var(--accent); background: var(--accent-soft); border-radius: 8px; padding: 7px 10px; overflow-wrap: anywhere; }
.line .el-button { flex: none; }
p { color: var(--fg-dim); margin: 0; }
fieldset { margin: 0; padding: 0; min-width: 0; border: 0; }
legend { font-weight: 600; padding: 0; }
.choices { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 5px; }
label { display: flex; align-items: start; gap: 8px; padding: 8px 10px; cursor: pointer; border: 1px solid var(--border); border-radius: 9px; }
label:has(:checked) { background: var(--accent-soft); border-color: var(--accent); }
label:has(:disabled) { cursor: default; }
label small { display: block; font-size: 12px; color: var(--fg-dim); }
label small.online { color: var(--success); }
label input { margin: 3px 0 0; accent-color: var(--accent); flex: none; }
.repo { padding-top: 6px; border-top: 1px solid var(--border); }
.repo code { font: 12px var(--mono); user-select: all; color: var(--fg-dim); }
.repo p { margin-top: 4px; }
.issued { background: var(--accent-soft); padding: 10px 12px; border-radius: 8px; }
.issued textarea { width: 100%; margin-top: 6px; font: 12px var(--mono); }
[role=alert] { color: var(--danger); }
.actions { width: 100%; flex-wrap: wrap; justify-content: flex-end; }
.actions .el-button { margin-left: 0; }
.revoke { margin-right: auto; }
@media (max-width: 950px) { .mcp-trigger { padding: 0 6px; } .mcp-trigger .el-icon { display: none; } }
@media (max-width: 470px) { .choices { grid-template-columns: minmax(0, 1fr); } }
</style>
