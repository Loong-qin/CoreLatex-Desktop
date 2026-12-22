<script setup>
import { computed, onDeactivated, ref, watch } from 'vue';
import { Warning } from '@element-plus/icons-vue';
import { useEditorStore } from '../../stores/editor.js';
import { engineNames, useProjectTex, versionLabel } from '../../stores/desktopTex.js';
import { useProjectContext } from '../../lib/projectContext.js';
import DesktopCompileMenu from './DesktopCompileMenu.vue';
import UiIcon from '../UiIcon.vue';

defineProps({ previewVisible: Boolean });
const emit = defineEmits(['compile', 'open-preview']);
const store = useEditorStore();
const { tex, engine, version, runtime, problem } = useProjectTex(store);
const context = useProjectContext();
const visible = ref(false);
const running = computed(() => store.compile.status === 'running');
const busy = computed(() => running.value || store.compileSettingsSaving);
// An agent in this or another open project may have installed a version.
watch(visible, open => { if (open) void tex.load(); });

// Recheck the shared inventory on return from Settings, even if the PDF drawer
// has never been opened. KeepAlive can leave the project mounted while hidden.
watch(() => [store.projectId, context?.active.value ?? true], ([id, active]) => {
  if (id && active) void tex.load();
  else visible.value = false;
}, { immediate: true });
onDeactivated(() => { visible.value = false; });
</script>

<template>
  <section class="compile-bar" aria-label="项目编译">
    <button v-if="store.compile.status === 'failed' && !previewVisible" class="ghost show-error" type="button"
      :title="store.compile.errors[0]?.message" @click="emit('open-preview')">
      <el-icon aria-hidden="true"><Warning /></el-icon>查看错误
    </button>
    <el-popover v-model:visible="visible" trigger="click" placement="bottom-end" :show-arrow="false"
      :persistent="false" :width="338" :hide-after="0" :offset="7">
      <template #reference>
        <button class="desktop-compile-picker" type="button" :aria-expanded="visible" aria-haspopup="dialog"
          :title="problem || '切换项目编译器、下载或切换 TeX Live 版本'">
          <el-icon v-if="problem" class="problem" aria-label="编译环境不可用"><Warning /></el-icon>
          <span class="picker-label">编译器</span>
          <strong>{{ engineNames[engine] || engine }}</strong>
          <span class="runtime-name">{{ versionLabel(runtime || { version }, true) }}</span>
          <UiIcon name="down" />
        </button>
      </template>
      <div class="popover-content" role="dialog" aria-label="项目编译设置" @keydown.esc.stop="visible = false">
        <DesktopCompileMenu @close="visible = false" />
      </div>
    </el-popover>
    <button class="primary desktop-compile-run" type="button" :aria-busy="busy"
      :disabled="busy || !store.project || store.myRole === 'viewer'"
      title="编译并打开 PDF 预览（Ctrl + S）" @click="emit('compile')">
      <UiIcon :name="busy ? 'loading' : 'play'" />
      <span aria-live="polite">{{ running ? '编译中' : store.compileSettingsSaving ? '保存中' : '编译' }}</span>
    </button>
  </section>
</template>

<style scoped>
.compile-bar, button { display: flex; align-items: center; gap: 6px; }
.compile-bar { flex: none; white-space: nowrap; }
button { height: 32px; padding: 0 10px; border-radius: 8px; font-size: 12px; }
.desktop-compile-picker {
  color: var(--fg-dim); background: var(--desk-field, var(--glass-inset));
  border: 1px solid var(--glass-edge); box-shadow: var(--glass-highlight);
}
.desktop-compile-picker[aria-expanded="true"] { border-color: var(--accent); }
.desktop-compile-picker strong { color: var(--fg); font-weight: 600; }
.runtime-name { border-left: 1px solid var(--border); margin-left: 3px; padding-left: 9px; }
.desktop-compile-run { width: 80px; flex: none; justify-content: center; gap: 4px; }
.desktop-compile-run .ui-icon { width: 16px; height: 16px; }
.desktop-compile-run span { width: 3em; text-align: center; }
.desktop-compile-run[aria-busy="true"] { cursor: progress; opacity: .9; }
.desktop-compile-run:active:not(:disabled) { transform: none; }
.show-error, .problem { color: var(--danger); }
.popover-content { max-height: min(68vh, 490px); overflow-y: auto; padding: 3px; }
@media (max-width: 950px) { .picker-label { display: none; } }
@media (max-width: 760px) { .runtime-name { display: none; } }
@media (max-width: 570px) {
  .show-error { display: none; }
  .compile-bar { gap: 3px; }
  button { padding-inline: 5px; }
}
</style>
