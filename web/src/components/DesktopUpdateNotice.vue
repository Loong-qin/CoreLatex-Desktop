<script setup>
import { ref, watch } from 'vue';
import { Close } from '@element-plus/icons-vue';
import { updateSettings, useDesktopUpdatesStore } from '../stores/desktopUpdates.js';
import BrandMark from './BrandMark.vue';

const updates = useDesktopUpdatesStore();
const visible = ref(false);
// Dismiss only this announcement. The dots follow the installed version,
// independently of whether the announcement was closed or the page visited.
watch(() => updates.available ? updates.info.latestVersion : null, (version, _, onCleanup) => {
  visible.value = !!version && !updates.viewing;
  if (!visible.value) return;
  const timeout = setTimeout(() => { visible.value = false; }, 10_000);
  onCleanup(() => clearTimeout(timeout));
}, { immediate: true });
watch(() => updates.viewing, viewing => { if (viewing) visible.value = false; });
</script>

<template>
  <aside v-if="visible" class="update-notice" role="status" aria-label="软件更新">
    <BrandMark :size="36" aria-hidden="true" />
    <div>
      <strong>CoreLatex {{ updates.info.latestVersion }} {{ updates.ready ? '已下载' : '可用' }}</strong>
      <RouterLink :to="updateSettings" @click="visible = false">查看更新</RouterLink>
    </div>
    <button type="button" class="ghost" aria-label="关闭更新提醒" @click="visible = false">
      <el-icon aria-hidden="true"><Close /></el-icon>
    </button>
  </aside>
</template>

<style scoped>
.update-notice {
  --notice-inset: clamp(10px, 3vw, 20px);
  position: fixed; right: var(--notice-inset); bottom: var(--notice-inset); z-index: 1500;
  max-width: min(380px, 100vw - 2 * var(--notice-inset));
  max-height: calc(100dvh - 2 * var(--notice-inset)); overflow: auto;
  display: flex; align-items: center; gap: clamp(8px, 2vw, 12px); padding: 14px 12px 14px 16px;
  border-radius: 14px; border: 1px solid var(--glass-edge); color: var(--fg);
  background: var(--glass-g2-bg); backdrop-filter: var(--glass-g2-filter); box-shadow: var(--shadow-md);
}
.update-notice > svg, button { flex: none; }
.update-notice > div { min-width: 0; }
strong { display: block; font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
a { display: inline-block; margin-top: 5px; color: var(--accent-hover); font-size: 12px; }
a:hover { text-decoration: underline; }
button { align-self: flex-start; padding: 6px; margin: -4px -3px 0 6px; color: var(--fg-dim); }
</style>
