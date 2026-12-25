<script setup>
import { computed } from 'vue';
import { fmtBytes } from '../api.js';
import { installing, versionLabel } from '../stores/desktopTex.js';

const props = defineProps({ item: { type: Object, required: true } });
const total = computed(() => props.item.download?.total || props.item.downloadBytes);
const progress = computed(() => {
  const { state, received = 0 } = props.item.download;
  if (state === 'starting') return '正在准备下载…';
  if (state === 'extracting') return '正在解压安装…';
  if (!total.value) return `已下载 ${fmtBytes(received)}`;
  return `正在下载 ${Math.min(100, Math.floor(100 * received / total.value))}% · ${fmtBytes(received)} / ${fmtBytes(total.value)}`;
});
</script>

<template>
  <template v-if="installing(item)">
    <small role="status">{{ progress }}</small>
    <progress :aria-label="(item.name || versionLabel(item)) + ' 安装进度'" :max="total || 1"
      :value="item.download.state === 'downloading' && total ? item.download.received || 0 : undefined" />
  </template>
  <small v-else-if="item.download?.state === 'error'" role="alert">{{ item.download.error || '下载失败，请重试。' }}</small>
  <small v-else-if="item.error && (item.installed || !item.downloadable)" role="alert">{{ item.error }}</small>
</template>

<style scoped>
small { display: block; margin-top: 3px; font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; color: var(--fg-dim); }
[role="status"] { font-variant-numeric: tabular-nums; text-wrap: balance; }
[role="alert"] { color: var(--danger); }
progress { display: block; margin-top: 7px; width: 100%; height: 6px; accent-color: var(--accent); }
</style>
