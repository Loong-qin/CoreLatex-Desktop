<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { CircleCheck, Download, Refresh, TopRight, Warning } from '@element-plus/icons-vue';
import { fmtBytes } from '../api.js';
import { useDesktopUpdatesStore } from '../stores/desktopUpdates.js';
import { useUiStore } from '../stores/ui.js';
import BrandMark from './BrandMark.vue';

const updates = useDesktopUpdatesStore();
const ui = useUiStore();
const info = computed(() => updates.info);
const confirming = ref(false);
const installError = ref('');
const releases = 'https://github.com/Loong-qin/CoreLatex-Desktop/releases';
const releaseUrl = computed(() => {
  const url = info.value.releaseUrl;
  return typeof url === 'string' && url.startsWith(releases + '/tag/') ? url : releases;
});
// Keep release notes plain text, including any HTML or external links.
const notes = computed(() => (info.value.notes || '')
  .replace(/^#{1,6}\s+/gm, '').replace(/^[-*] +/gm, '• ')
  .replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1'));
const percent = computed(() => info.value.total > 0
  ? Math.min(100, Math.floor(100 * info.value.received / info.value.total)) : null);
const status = computed(() => {
  if (updates.pending === 'cancel') return '正在取消下载…';
  if (updates.pending === 'download') return '正在准备下载…';
  if (updates.downloading) return percent.value === 100 ? '正在校验安装包…' : '正在下载更新';
  if (updates.checking) return '正在检查更新…';
  if (updates.ready) return '更新已下载';
  if (updates.available) return '有新版本可用';
  if (updates.error) return '暂时无法检查更新';
  return info.value.state === 'current' ? '已是最新版本' : '尚未检查更新';
});
function formatReleaseDate(iso) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return '';
  return new Date(iso).toLocaleDateString('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric',
  });
}
async function install() {
  if (confirming.value || !updates.ready || updates.checking) return;
  installError.value = '';
  if (typeof window.chrome?.webview?.postMessage !== 'function') {
    installError.value = '请在 CoreLatex 桌面应用内安装更新，或前往 GitHub 发布页手动下载。';
    return;
  }
  const version = info.value.latestVersion;
  confirming.value = true;
  try {
    const confirmed = await ui.confirm('CoreLatex 将保存文稿和设置，然后退出并启动安装程序。请先完成编译和 AI 任务。',
      '安装 CoreLatex ' + version + '？', { confirmText: '退出并安装', cancelText: '稍后再说' });
    if (!confirmed || !updates.viewing) return;
    if (!updates.ready || updates.checking || version !== info.value.latestVersion) {
      installError.value = '更新状态已变化，请重新确认要安装的版本。';
      return;
    }
    window.chrome.webview.postMessage('install-update');
  } catch {
    installError.value = '无法启动安装程序，请重试或前往 GitHub 发布页手动下载。';
  } finally {
    confirming.value = false;
  }
}

onMounted(() => {
  updates.viewing = true;
  void updates.checkOnVisit();
});
onBeforeUnmount(() => { updates.viewing = false; });
</script>

<template>
  <section class="desktop-updates" aria-labelledby="updates-heading">
    <header>
      <h2 id="updates-heading">版本与管理</h2>
      <el-button :icon="Refresh" :loading="updates.checking"
        :disabled="updates.downloading || !!updates.pending || confirming"
        @click="installError = ''; updates.check()">
        {{ updates.checking ? '检查中' : updates.error ? '重新检查' : '检查更新' }}
      </el-button>
    </header>

    <div class="version-summary">
      <BrandMark :size="52" aria-hidden="true" />
      <div class="product">
        <h3>CoreLatex 桌面版</h3>
        <p>当前版本 <strong>{{ info.currentVersion || '—' }}</strong></p>
      </div>
      <span role="status" class="status" :class="{ muted: !updates.available && updates.error }">
        <el-icon v-if="updates.ready || (!updates.error && !updates.checking && info.state === 'current')" aria-hidden="true"><CircleCheck /></el-icon>
        {{ status }}
      </span>
    </div>

    <div v-if="updates.available" class="available">
      <div class="release-row">
        <div class="release-version">
          <h3>可安装版本 <strong>{{ info.latestVersion }}</strong></h3>
          <p v-if="updates.downloading" class="transfer">
            <template v-if="percent != null">{{ percent }}% · </template>
            {{ fmtBytes(info.received || 0) }}<template v-if="info.total"> / {{ fmtBytes(info.total) }}</template>
          </p>
          <p v-else-if="updates.ready">准备就绪，可在方便时安装。</p>
          <p v-else-if="updates.cachedOnly && !updates.checking">请联网重新检查，确认安装包后即可下载。</p>
          <p v-else-if="info.total">安装包大小 {{ fmtBytes(info.total) }}</p>
        </div>
        <el-button v-if="updates.downloading" :loading="updates.pending === 'cancel'" @click="updates.cancel">取消下载</el-button>
        <el-button v-else-if="updates.ready" type="primary" :disabled="updates.checking || confirming" @click="install">退出并安装</el-button>
        <el-button v-else-if="!updates.cachedOnly" type="primary" :icon="Download" :loading="updates.pending === 'download'"
          :disabled="updates.checking || !!updates.pending" @click="updates.download">
          {{ updates.error ? '重试下载' : '下载更新' }}
        </el-button>
      </div>
      <progress v-if="updates.downloading" aria-label="更新下载进度"
        :max="info.total || 1" :value="info.total ? info.received || 0 : undefined" />
    </div>
    <div v-if="installError || updates.error" class="problem" role="alert">
      <el-icon aria-hidden="true"><Warning /></el-icon>
      <span>{{ installError || updates.error }}</span>
    </div>

    <section v-if="info.notes || info.publishedAt" class="release-notes" aria-labelledby="notes-heading">
      <div class="release-row">
        <h3 id="notes-heading">发行说明 <span v-if="info.latestVersion">{{ info.latestVersion }}</span></h3>
        <time v-if="info.publishedAt" :datetime="info.publishedAt">{{ formatReleaseDate(info.publishedAt) }}</time>
      </div>
      <p v-if="info.notes" class="notes">{{ notes }}</p>
      <p v-else>此版本未提供发行说明。</p>
    </section>
    <footer>
      <p>启动时和每隔 6 小时自动检查更新。下载与安装由你确认。</p>
      <a :href="releaseUrl" target="_blank" rel="noopener noreferrer">GitHub 发布页 <el-icon aria-hidden="true"><TopRight /></el-icon></a>
    </footer>
  </section>
</template>

<style scoped>
.desktop-updates { color: var(--fg); font-size: 13px; container-type: inline-size; overflow-wrap: anywhere; }
header, .version-summary, .release-row, footer { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 12px; }
h2, h3, p { margin: 0; }
h2 { font-size: 17px; font-weight: 600; letter-spacing: -.3px; }
h3 { font-size: 14px; font-weight: 600; }
p, time { color: var(--fg-dim); font-size: 12px; line-height: 1.75; }
.version-summary p, .release-version p { margin-top: 4px; }
strong, .transfer { font-variant-numeric: tabular-nums; }
strong { margin-left: 4px; font-weight: 600; color: var(--fg); }
.version-summary {
  margin-top: 16px; padding: 20px; gap: 14px; border-radius: 12px;
  border: 1px solid var(--border); background: var(--desk-sheen, none), var(--glass-inset);
  box-shadow: var(--glass-highlight);
}
.product { flex: 1 1 150px; min-width: 0; }
.product h3 { font-size: 16px; }
.status, .problem, a { display: inline-flex; align-items: center; gap: 6px; }
.status { color: var(--accent-hover); font-size: 12px; font-weight: 600; }
.status .el-icon, .problem .el-icon { flex: none; font-size: 16px; }
.status.muted, h3 span { color: var(--fg-dim); }
.available { padding: 22px 0 0; }
.release-version { flex: 1 1 180px; min-width: 0; }
progress { display: block; margin-top: 12px; width: 100%; height: 7px; accent-color: var(--accent); }
.problem { margin-top: 15px; color: var(--danger); line-height: 1.7; font-size: 12px; }
.problem span, .notes { user-select: text; }
.release-notes, footer { margin-top: 22px; padding-top: 20px; border-top: 1px solid var(--border); }
.release-notes p { margin-top: 12px; }
h3 span { margin-left: 5px; font-size: 12px; font-weight: 500; }
.notes { white-space: pre-wrap; line-height: 1.9; font-size: 13px; color: var(--fg); }
footer { align-items: baseline; }
a { flex: none; color: var(--accent-hover); font-size: 12px; font-weight: 550; }
a:hover { text-decoration: underline; }
@container (max-width: 440px) {
  .version-summary { display: grid; grid-template-columns: 40px minmax(0, 1fr); padding: 14px; gap: 6px 12px; }
  .version-summary > svg { width: 40px; height: 40px; }
  .status { grid-column: 2; }
  .available { padding-top: 16px; }
  .release-notes, footer { margin-top: 16px; padding-top: 15px; }
}
@container (max-width: 320px) {
  .available .el-button { width: 100%; }
}
</style>
