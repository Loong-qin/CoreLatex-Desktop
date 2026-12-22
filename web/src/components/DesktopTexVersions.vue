<script setup>
import { ref } from 'vue';
import { CircleCheck, Download, Refresh, Warning } from '@element-plus/icons-vue';
import { fmtBytes } from '../api.js';
import { available, engineNames, installing, useDesktopTexStore, versionLabel } from '../stores/desktopTex.js';
import { useUiStore } from '../stores/ui.js';

const props = defineProps({ manage: Boolean, currentVersion: String, currentEngine: String, locked: Boolean });
const emit = defineEmits(['select']);
const tex = useDesktopTexStore();
const ui = useUiStore();
const uninstallError = ref(null);

function progressText({ download, downloadBytes }) {
  if (download.state === 'starting') return '正在准备下载…';
  if (download.state === 'extracting') return '正在解压安装…';
  const total = download.total || downloadBytes;
  const received = download.received || 0;
  if (!total) return `已下载 ${fmtBytes(received)}`;
  return `正在下载 ${Math.min(100, Math.floor(100 * received / total))}% · ${fmtBytes(received)} / ${fmtBytes(total)}`;
}

function replacement(item) {
  if (props.manage || item.version === props.currentVersion || item.engines.includes(props.currentEngine)) return '';
  return item.engines.find(id => engineNames[id]);
}
function select(item) {
  if (props.locked || !available(item) || item.version === props.currentVersion) return;
  // A version with a different engine set must be saved atomically. Its row
  // states the replacement before the user chooses it.
  const engine = replacement(item);
  emit('select', { texVersion: item.version, ...(engine ? { engine } : {}) });
}
async function remove(item) {
  uninstallError.value = null;
  const confirmed = await ui.confirm('卸载后需要重新下载才能使用此版本。项目和附加宏包将保留，重新安装后可继续使用。', '卸载 ' + versionLabel(item) + '？', { confirmText: '卸载' });
  if (!confirmed) return;
  try { await tex.uninstall(item); }
  catch (e) { uninstallError.value = { version: item.version, message: e.message || '卸载失败，请重试。' }; }
}
</script>

<template>
  <div class="tex-versions" :class="{ manage }">
    <div v-for="item in tex.versions" :key="item.version" class="version" :data-tex-version="item.version">
      <button v-if="!manage && available(item)" type="button" class="ghost tex-switch"
        :aria-pressed="currentVersion === item.version" :disabled="locked" @click="select(item)">
        <span>
          <strong>{{ versionLabel(item) }}</strong>
          <small v-if="replacement(item)">同时改用 {{ engineNames[replacement(item)] }}</small>
          <small v-if="item.warning" class="compatibility">{{ item.warning }}</small>
        </span>
        <el-icon v-if="currentVersion === item.version" aria-label="当前版本"><CircleCheck /></el-icon>
        <span v-else class="change">切换</span>
      </button>
      <template v-else>
        <div class="detail">
          <strong>{{ versionLabel(item) }}</strong>
          <small v-if="item.warning" class="compatibility">{{ item.warning }}</small>
          <small v-if="manage && item.engines.length">{{ item.engines.join(' · ') }}</small>
          <template v-if="installing(item)">
            <small role="status">{{ progressText(item) }}</small>
            <progress :aria-label="'TeX Live ' + item.version + ' 安装进度'"
              :max="item.download.total || item.downloadBytes || 1"
              :value="item.download.state === 'downloading' && (item.download.total || item.downloadBytes) ? item.download.received || 0 : undefined" />
          </template>
          <small v-else-if="item.download?.state === 'error'" role="alert">{{ item.download.error || '下载失败，请重试。' }}</small>
          <small v-else-if="!item.available && item.downloadable && !item.installed">
            可下载{{ item.downloadBytes ? ' · ' + fmtBytes(item.downloadBytes) : '' }}
          </small>
          <small v-else-if="item.error" role="alert">{{ item.error }}</small>
          <small v-if="uninstallError?.version === item.version" role="alert">{{ uninstallError.message }}</small>
        </div>
        <span v-if="item.available" class="installed"><el-icon><CircleCheck /></el-icon>已安装</span>
        <button v-else-if="item.downloadable && !item.installed && item.version !== 'system' && !installing(item)"
          class="tex-download" type="button" :disabled="tex.loading || tex.busy" :title="'下载并安装 ' + versionLabel(item)"
          @click="tex.download(item)">
          <el-icon aria-hidden="true"><Refresh v-if="item.download?.state === 'error'" /><Download v-else /></el-icon>
          {{ item.download?.state === 'error' ? '重试下载' : manage ? '下载并安装' : '下载' }}
        </button>
        <span v-else-if="!installing(item)" class="missing"><el-icon><Warning /></el-icon>不可用</span>
        <button v-if="manage && item.downloadable && item.installed && item.version !== 'system'"
          type="button" class="ghost tex-uninstall" :disabled="tex.busy || tex.loading" @click="remove(item)">
          {{ tex.removing === item.version ? '卸载中…' : '卸载' }}
        </button>
      </template>
    </div>
  </div>
</template>

<style scoped>
.tex-versions { display: grid; gap: 4px; font-size: 12px; }
.version, button, .installed, .missing { display: flex; align-items: center; gap: 5px; }
.version { min-width: 0; gap: 10px; padding: 7px 8px; border-radius: 8px; background: var(--glass-inset); }
.version:has(.tex-switch) { padding: 0; }
.manage { gap: 0; }
.manage .version { padding: 16px 0; border-radius: 0; border-top: 1px solid var(--border); background: none; flex-wrap: wrap; }
.manage .detail { flex-basis: 170px; }
.manage strong { font-size: 13px; }
.detail { flex: 1; min-width: 0; }
strong { font-weight: 600; overflow-wrap: anywhere; }
small { display: block; margin-top: 3px; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; }
small, .change, .installed { color: var(--fg-dim); }
button { padding: 5px 9px; font-size: 12px; }
button:not(.tex-switch), .installed, .missing { white-space: nowrap; }
.tex-switch { width: 100%; justify-content: space-between; text-align: left; padding: 9px 8px; }
.tex-switch[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--glass-edge); }
.tex-switch .el-icon { font-size: 16px; flex: none; }
.change { flex: none; }
.compatibility { white-space: normal; text-align: left; color: var(--fg-dim); }
.tex-download .el-icon { font-size: 15px; }
.tex-uninstall { color: var(--fg-dim); }
.tex-uninstall:hover:not(:disabled), [role="alert"], .missing { color: var(--danger); }
progress { display: block; margin-top: 7px; width: 100%; height: 6px; accent-color: var(--fg); }
</style>
