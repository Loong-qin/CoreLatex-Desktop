<script setup>
import { CircleCheck, Download, Monitor, Picture, Refresh } from '@element-plus/icons-vue';
import { installing, useDesktopTexStore } from '../stores/desktopTex.js';
import DesktopDownloadStatus from './DesktopDownloadStatus.vue';

defineProps({ item: { type: Object, required: true } });
const tex = useDesktopTexStore();
</script>

<template>
  <div class="desktop-tool" :data-tool="item.tool">
    <el-icon class="tool-icon" aria-hidden="true"><Monitor v-if="item.tool === 'python'" /><Picture v-else /></el-icon>
    <div class="tool-detail">
      <strong>{{ item.name }}</strong>
      <p>{{ item.tool === 'python' ? '运行项目脚本、管理 Python 依赖、搜索和安装 TeX 宏包' : '生成 PDF 插图与页面预览' }}</p>
      <DesktopDownloadStatus v-if="!item.available" :item="item" />
    </div>
    <span v-if="item.available" class="installed"><el-icon><CircleCheck /></el-icon>已安装</span>
    <button v-else-if="item.downloadable && !installing(item)" type="button" :disabled="tex.loading || tex.busy"
      :aria-label="(item.download?.state === 'error' ? '重试下载 ' : '下载并安装 ') + item.name" @click="tex.download(item)">
      <el-icon aria-hidden="true"><Refresh v-if="item.download?.state === 'error'" /><Download v-else /></el-icon>
      {{ item.download?.state === 'error' ? '重试下载' : '下载并安装' }}
    </button>
    <span v-else-if="!item.downloadable">未检测到</span>
  </div>
</template>

<style scoped>
.desktop-tool, button, .installed { display: flex; align-items: center; gap: 5px; font-size: 12px; }
.desktop-tool { border-top: 1px solid var(--border); gap: 16px; padding: 16px 0; flex-wrap: wrap; }
.tool-icon { padding: 10px; width: 38px; height: 38px; border-radius: 10px; font-size: 18px; color: var(--accent); background: var(--accent-soft); }
.tool-detail { flex: 1 1 160px; min-width: 0; overflow-wrap: anywhere; }
strong { font-size: 13px; }
p { color: var(--fg-dim); line-height: 1.7; margin: 5px 0 0; }
.installed { color: var(--accent); }
button { padding: 5px 9px; }
@container settings-content (max-width: 360px) {
  .desktop-tool { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px 10px; padding-block: 14px; }
  .desktop-tool > :is(span, button) { grid-column: 2; justify-self: start; }
}
</style>
