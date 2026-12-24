<script setup>
import { useDesktopUpdatesStore } from '../stores/desktopUpdates.js';

const updates = useDesktopUpdatesStore();
</script>

<template>
  <span v-if="updates.available" class="update-dot" role="img"
    :title="'可更新至 ' + updates.info.latestVersion" aria-label="有新版本可用"></span>
</template>

<style scoped>
.update-dot {
  flex: none; display: inline-block; width: 8px; height: 8px; border-radius: 50%;
  background: #e34b4b; margin-left: 9px; box-shadow: 0 0 0 2px var(--bg2);
}
@media (forced-colors: active) { .update-dot { background: Highlight; forced-color-adjust: none; } }
</style>
