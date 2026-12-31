<script setup>
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { ArrowRight, Connection, CopyDocument, Lock, Warning } from '@element-plus/icons-vue';
import { desktopFiles } from '#editor-files';
import { api } from '../../api.js';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { useWorkspaceContext } from '../../lib/projectContext.js';
import { createDesktopMcpProject, mcpResultLabels, mcpTaskLabel } from '../../lib/desktopMcpProject.js';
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
const projectWrites = computed(() => (manageProjects.value && mode.value === 'repair') ||
  (selected.value?.manageProjects && selected.value.mode === 'repair'));
const canCopy = computed(() => issued.value && matchesPermissions(selected.value, permissions.value));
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
  if (syncError.value) return '状态未知';
  if (!status.value) return '正在读取…';
  const grant = status.value[id];
  if (!grant) return '当前版本不支持';
  if (!grant.enabled) return '未授权';
  return (grant.mode === 'repair' ? '修复' : '只读') + (grant.extended ? ' · 完整工具' : '') +
    (grant.manageProjects ? ' · 项目管理' : '') + (grant.active ? ' · 已连接' : ' · 已授权');
}
const summary = computed(() => [
  ...activities.value.map(mcpTaskLabel),
  ...scopes.map(({ id, name }) => name + ' · ' + stateLabel(id)),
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
  if (busy.value || !visible.value || !current() || !selected.value || (!revoke && (store.readOnly || syncError.value))) return;
  const session = opening;
  const automatic = follow.value;
  const target = automatic ? endpoint + '?scope=follow' : endpoint;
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
    const requestedPermissions = permissions.value;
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

const commandExample = computed(() => {
  const grant = selected.value?.enabled ? selected.value : permissions.value;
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
      if (help.value) help.value.open = true;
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
        <span :id="titleId" :class="titleClass">CoreLatex MCP 插件</span>
        <div class="target">
          <span>当前项目</span>
          <strong class="project" :title="store.project?.name">{{ store.project?.name }}</strong>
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
        <p v-if="follow">同一 Windows 账户下的本机客户端默认可访问所有已打开的项目。切换标签只影响新任务。</p>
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
        <label class="extended">
          <input v-model="manageProjects" type="checkbox" name="mcp-manage-projects" />
          <span><strong>项目管理</strong><small>{{ follow ? '可查看你的所有项目，包括已归档和回收站中的项目。' : '仅可管理此项目，包括查看归档和回收站状态。' }}可操作标签、导出 ZIP 和下载 PDF。</small></span>
        </label>
      </fieldset>
      <p v-else>当前项目只读，无法生成新配置。</p>
      <p v-if="manageProjects || selected?.manageProjects" class="project-notice">
        只读模式也可打开正常项目、切换和关闭标签。关闭标签不会删除项目。已保存的项目 ZIP 和正式 PDF 会存入本机下载文件夹。已归档项目可下载，回收站中的项目不可下载。
      </p>
      <p v-if="projectWrites" class="project-notice">
        <strong>项目管理操作会直接生效。</strong>修复模式可<template v-if="follow">新建项目、</template>重命名、归档、取消归档、移入回收站和恢复{{ follow ? '项目' : '此项目' }}，无法永久删除。<template v-if="!follow">新建项目需授权自动跟随。</template>
      </p>
      <p v-if="extended || selected?.extended" class="tool-notice">
        完整工具可按需读取当前源码选区和未保存的上下文。
        <template v-if="(extended && mode === 'repair') || (selected?.extended && selected.mode === 'repair')">修复可直接修改工作区和记忆、安装依赖，脚本受系统设置限制。</template>内置协作会消耗已配置模型的额度。
      </p>
      <p v-if="mode === 'repair' || selected?.mode === 'repair'" class="review">
        保留前可点击「编译」查看待审稿。在「合并更改」中逐条审阅，只有保留的文稿修改才会写入正文。使用同一年份 TeX Live 的项目共享宏包。
      </p>
      <p class="privacy">重启后授权仍有效。客户端在实际连接时可按需启动桌面版。智能体可能向模型服务发送项目文件、风格、记忆和 PDF 预览。</p>
      <div class="setup">
        <details ref="help">
          <summary><el-icon aria-hidden="true"><ArrowRight /></el-icon>接入说明与任务示例</summary>
          <code>{{ repository }}</code>
          <template v-if="follow">
            <p>可让智能体按仓库 README 自动安装，无需复制配置。</p>
            <p>新任务默认使用当前项目，也可按名称指定其他已打开的项目。任务完成或放弃后解除锁定。</p>
          </template>
          <p v-else>生成配置后，粘贴到可信客户端的 MCP 设置中。两种授权可分别重置或撤销。</p>
          <p>可直接说“用 CoreLatex”并说明任务。Codex 安装技能后也可输入 $corelatex 并附上任务。仅在客户端支持时使用 /corelatex。</p>
          <p>旧授权的范围保持不变。未开启项目管理时，自动跟随只能列出已打开的项目，单项目授权只能列出此项目。两者均不能操作标签、导出 ZIP 或下载 PDF。</p>
          <p v-if="manageProjects || selected?.manageProjects">ZIP 默认不含工作区，加入工作区还需开启「完整工具」。如需本次任务的试编译预览 PDF，请在任务结束前明确要求下载。</p>
          <div class="command-example">
            <code>{{ commandExample }}</code>
            <el-button size="small" text :icon="CopyDocument" @click="copy('command')">复制示例</el-button>
          </div>
        </details>
        <el-button size="small" text :icon="CopyDocument" title="复制官方插件仓库地址" @click="copy('repository')">复制地址</el-button>
      </div>
      <div v-if="canCopy" class="issued">
        <strong role="status">{{ follow ? '已开启自动跟随。自动安装的客户端无需复制配置。' : '已生成配置，请粘贴到可信客户端的 MCP 设置中。' }}</strong>
        <p>配置含私密凭据，请勿发到聊天中。关闭弹窗或切换范围后无法再次复制。</p>
        <textarea v-if="manualCopy" ref="field" aria-label="MCP 配置" rows="3" readonly autocomplete="off" spellcheck="false" />
      </div>
      <p v-else-if="!follow && !store.readOnly && !selected?.enabled">配置含私密凭据，仅生成时可复制。</p>
      <p v-if="error" role="alert">{{ error }}</p>
      </template>
    </section>
    <template #footer>
      <el-button v-if="showTasks" @click="close">关闭</el-button>
      <template v-else>
      <p v-if="selected?.enabled" class="warning">
        <el-icon aria-hidden="true"><Warning /></el-icon>
        <span>{{ canCopy || store.readOnly ? '撤销' : '重置或撤销' }}会断开连接，旧配置立即失效，未提交的草稿将丢失。<template v-if="follow && !canCopy && !store.readOnly">自动安装的客户端重置后可重连。</template></span>
      </p>
      <div class="actions">
        <el-button v-if="selected?.enabled" class="revoke" type="danger" text :loading="busy === 'revoke'"
          :disabled="!!busy" @click="authorize(true)">{{ follow ? '撤销自动跟随' : '撤销授权' }}</el-button>
        <el-button @click="close">关闭</el-button>
        <el-button v-if="canCopy" :type="follow ? 'default' : 'primary'" :icon="CopyDocument" @click="copy('config')">复制 MCP 配置</el-button>
        <el-button v-else-if="!store.readOnly" type="primary" :disabled="!!busy || !selected || !!syncError"
          :loading="busy === 'generate'" @click="authorize()">{{ selected?.enabled ? '重置配置' : follow ? '开启自动跟随' : '授权并生成配置' }}</el-button>
      </div>
      </template>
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
.mcp-views { display: flex; gap: 4px; border-radius: 9px; padding: 3px; background: var(--bg3); }
.mcp-views button { flex: 1; min-height: 30px; border: 0; border-radius: 7px; background: transparent; color: var(--fg-dim); font: inherit; }
.mcp-views button[aria-pressed=true] { color: var(--accent); background: var(--surface-raised, var(--bg2)); box-shadow: var(--glass-highlight); font-weight: 600; }
p { color: var(--fg-dim); margin: 0; }
fieldset { margin: 0; padding: 0; min-width: 0; border: 0; }
legend { font-weight: 600; padding: 0; }
fieldset p, .review, .tool-notice, .project-notice { font-size: 12px; }
fieldset p { margin-top: 6px; }
.review, .tool-notice, .project-notice { margin-top: -6px; }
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
.setup > .el-button { grid-area: 1 / 2; color: var(--accent); }
.command-example { display: flex; align-items: center; gap: 8px; background: var(--accent-soft); border-radius: 6px; margin-top: 8px; padding: 8px; }
.command-example code { flex: 1; margin: 0; line-height: 1.6; }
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
