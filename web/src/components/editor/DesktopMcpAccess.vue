<script setup>
import { computed, ref, useId } from 'vue';
import { ArrowDown, CopyDocument, FolderOpened, Tools } from '@element-plus/icons-vue';

defineProps({
  scopes: { type: Array, required: true },
  followEnabled: Boolean,
  exampleUsesProjects: Boolean,
  disabled: Boolean,
  readOnly: Boolean,
  currentGrant: String,
  command: String,
  repository: String,
});
defineEmits(['copy']);
const scope = defineModel('scope', { required: true });
const mode = defineModel('mode', { required: true });
const extended = defineModel('extended', { required: true });
const manageProjects = defineModel('manageProjects', { required: true });
const follow = computed(() => scope.value === 'follow');
const repair = computed(() => mode.value === 'repair');
const modes = [{ id: 'read', name: '只读' }, { id: 'repair', name: '修复' }];
const sections = [{ id: 'access', name: '权限说明' }, { id: 'setup', name: '接入与示例' }];
const section = ref('');
const id = useId();
</script>

<template>
  <div class="access-panel">
    <fieldset :disabled="disabled">
      <legend>授权范围</legend>
      <div class="segments">
        <label v-for="item in scopes" :key="item.id" :title="item.title">
          <input v-model="scope" type="radio" name="mcp-scope" :value="item.id" :disabled="item.disabled" />
          <span>{{ item.name }}<small :class="{ online: item.active }">{{ item.state }}</small></span>
        </label>
      </div>
      <p v-if="follow">{{ manageProjects ? '新任务跟随当前标签，也可指定其他项目。' : '可访问所有已打开的项目，切换标签只影响新任务。' }}</p>
      <p v-else>仅连接此项目。<template v-if="followEnabled">自动跟随仍有效，可单独撤销。</template></p>
    </fieldset>

    <template v-if="!readOnly">
      <fieldset :disabled="disabled">
        <legend>授权模式</legend>
        <div class="segments">
          <label v-for="item in modes" :key="item.id">
            <input v-model="mode" type="radio" name="mcp-mode" :value="item.id" />
            <span>{{ item.name }}</span>
          </label>
        </div>
        <p>{{ repair ? '可修改草稿、补装宏包。正文修改需你审核。' : '可读取项目和试编译，不能改稿。' }}</p>
      </fieldset>
      <div class="extras" role="group" aria-label="可选权限">
        <label>
          <el-icon aria-hidden="true"><Tools /></el-icon>
          <span>
            <strong>完整工具</strong>
            <small>读取选区和未保存内容，可联网、{{ repair ? '修改' : '查看' }}工作区和记忆</small>
          </span>
          <input v-model="extended" type="checkbox" name="mcp-extended" role="switch" :disabled="disabled" />
        </label>
        <label>
          <el-icon aria-hidden="true"><FolderOpened /></el-icon>
          <span>
            <strong>项目管理</strong>
            <small>{{ follow ? '所有项目（含归档和回收站）' : '仅此项目' }}，可管理标签、导出 ZIP 和 PDF</small>
            <small v-if="manageProjects && repair" class="immediate"><template v-if="follow">新建、</template>改名、归档和移入回收站会直接生效</small>
          </span>
          <input v-model="manageProjects" type="checkbox" name="mcp-manage-projects" role="switch" :disabled="disabled" />
        </label>
      </div>
    </template>
    <p v-else>当前项目只读，无法生成新配置。</p>
    <p v-if="currentGrant" role="status" class="effective">
      当前授权 · {{ currentGrant }}<template v-if="!readOnly">（尚未更新）</template>
    </p>

    <div class="more">
      <p class="privacy">项目内容可能发送至模型服务。</p>
      <div class="links">
        <button v-for="item in sections" :key="item.id" type="button" :aria-expanded="section === item.id"
          :aria-controls="id + item.id" @click="section = section === item.id ? '' : item.id">
          {{ item.name }}<el-icon aria-hidden="true"><ArrowDown /></el-icon>
        </button>
      </div>
    </div>
    <div v-show="section === 'access'" :id="id + 'access'" class="notes">
      <p v-if="follow">同一 Windows 账户下的本机客户端可使用此授权。已开始的任务始终绑定原项目。</p>
      <p v-else>配置只适用于当前项目。两种授权互相独立。</p>
      <p>重启后授权仍有效。客户端可按需启动桌面版。文件、风格、记忆及 PDF 预览可能发给模型服务。</p>
      <p v-if="repair" class="review">点「编译」预览待审稿，再到「合并更改」逐条审阅。同一年份的 TeX Live 项目共享宏包。</p>
      <p v-if="extended" class="tool-notice">
        <b>完整工具</b>　可读取源码选区和未保存内容。<template v-if="repair">可导入 PDF 和图片，直接修改工作区和记忆、安装依赖。脚本受系统设置限制。</template>内置协作会消耗已配置模型的额度。
      </p>
      <template v-if="manageProjects">
        <p class="project-notice"><b>项目管理</b>　关闭标签不会删除项目。ZIP 和 PDF 保存在下载文件夹，已归档项目可下载，回收站中的项目不可下载。</p>
        <p v-if="repair">可{{ follow ? '新建项目、' : '' }}重命名、归档、取消归档、移入回收站和恢复，无法永久删除。</p>
      </template>
    </div>
    <div v-show="section === 'setup'" :id="id + 'setup'" class="notes">
      <p v-if="follow">让智能体按官方仓库的 README 安装，无需复制配置。</p>
      <p v-else>生成后，将配置粘贴到可信客户端的 MCP 设置。配置只展示一次，请勿分享。</p>
      <div class="copy-row">
        <code>{{ repository }}</code>
        <el-button size="small" text :icon="CopyDocument" @click="$emit('copy', 'repository')">复制地址</el-button>
      </div>
      <p>直接说“用 CoreLatex”并描述任务。Codex 可用 <code>$corelatex</code>，支持斜杠指令的客户端可用 <code>/corelatex</code>。</p>
      <p v-if="exampleUsesProjects">导出工作区需开启「完整工具」。请在任务结束前下载试编译的 PDF。</p>
      <div class="copy-row">
        <code>{{ command }}</code>
        <el-button size="small" text :icon="CopyDocument" @click="$emit('copy', 'command')">复制示例</el-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.access-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
legend { float: left; width: 80px; padding: 0; font-weight: 600; line-height: 34px; }
p, small { margin: 0; color: var(--fg-dim); font-size: 12px; }
fieldset p { clear: both; margin: 4px 0 0 80px; }
.segments { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 3px; gap: 3px; border-radius: 10px; background: var(--bg3); }
.segments label { position: relative; }
.segments input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.segments span {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center; column-gap: 9px;
  min-height: 30px; height: 100%; padding: 3px 6px; border-radius: 7px; cursor: pointer; color: var(--fg-dim);
}
.segments label:hover span { color: var(--fg); }
.segments input:checked + span {
  background: var(--surface-raised); color: var(--accent); font-weight: 650;
  box-shadow: 0 1px 4px #00000014, inset 0 0 0 1px var(--border);
}
html.dark .segments input:checked + span {
  background: color-mix(in srgb, var(--accent) 21%, var(--surface-raised));
  color: var(--fg);
}
.segments small { font-size: 11px; font-weight: 400; }
.online { color: var(--success); }
input:focus-visible + span, .extras input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
input:disabled + span, .extras input:disabled { cursor: default; opacity: .6; }
.extras { border-block: 1px solid var(--border); padding-block: 3px; }
.extras label { display: flex; align-items: center; gap: 11px; padding: 9px 2px; cursor: pointer; }
.extras label:has(:disabled) { cursor: default; }
.extras label:hover:has(:enabled) strong { color: var(--accent); }
.extras .el-icon { font-size: 17px; color: var(--fg-dim); }
.extras span { flex: 1; }
.extras strong { font-weight: 600; }
.extras small { display: block; margin-top: 1px; }
.extras .immediate { color: color-mix(in srgb, var(--warn) 76%, var(--fg)); }
.extras input {
  flex: none; appearance: none; cursor: pointer; width: 34px; height: 20px; padding: 3px; border: 0; margin: 0;
  border-radius: 20px; background: var(--fg-muted);
}
.extras input::before {
  content: ''; display: block; width: 14px; height: 14px; border-radius: 50%; background: white; box-shadow: 0 1px 3px #0002;
}
.extras input:checked { background: var(--accent); }
.extras input:checked::before { transform: translateX(14px); background: var(--on-accent); }
.effective { color: var(--accent); }
.more, .links, .links button, .copy-row { display: flex; align-items: center; }
.more, .links { gap: 12px; flex-wrap: wrap; }
.more { justify-content: space-between; row-gap: 3px; margin-block: -3px; }
.links button {
  font: inherit; font-size: 12px; color: var(--fg-dim); cursor: pointer; border: 0; background: none;
  gap: 4px; padding: 4px 0;
}
.links button:hover, .links button[aria-expanded=true] { color: var(--accent); }
.links button[aria-expanded=true] .el-icon { transform: rotate(180deg); }
.notes { padding: 11px 13px; background: var(--glass-inset); border-radius: 9px; }
.notes > * + * { margin-top: 7px; }
.copy-row { gap: 6px; }
code { font: 12px/1.6 var(--mono); overflow-wrap: anywhere; user-select: all; }
.copy-row code { flex: 1; }
.copy-row .el-button { padding-inline: 4px; color: var(--accent); }
@media (max-width: 500px) {
  legend { float: none; width: auto; line-height: 1.5; margin-bottom: 5px; }
  fieldset p { margin-left: 0; }
  .access-panel { gap: 11px; }
  .segments span { column-gap: 5px; }
  .extras .el-icon { display: none; }
}
@media (forced-colors: active) {
  .segments input:checked + span { outline: 2px solid Highlight; }
  .extras input { appearance: auto; }
  .extras input::before { display: none; }
}
</style>
