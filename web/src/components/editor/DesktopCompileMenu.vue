<script setup>
import { computed } from 'vue';
import { RouterLink } from 'vue-router';
import { Setting } from '@element-plus/icons-vue';
import { useEditorStore } from '../../stores/editor.js';
import { useUiStore } from '../../stores/ui.js';
import { available, engineNames, runtimeSettings, useProjectTex } from '../../stores/desktopTex.js';
import DesktopTexVersions from '../DesktopTexVersions.vue';
import UiIcon from '../UiIcon.vue';

const emit = defineEmits(['close']);
const store = useEditorStore();
const { tex, engine, version, runtime, problem } = useProjectTex(store);
const ui = useUiStore();
const locked = computed(() => !store.project || store.myRole === 'viewer' || store.compileSettingsSaving);
function openPythonPackages() {
  emit('close');
  store.pythonPackagesOpen = true;
}
async function save(changes) {
  if (locked.value || (changes.engine === engine.value && !changes.texVersion)) return;
  const { projectId, projectVersion } = store;
  try {
    await store.saveCompileSettings(changes);
  } catch (error) {
    if (store.isCurrentProject(projectId, projectVersion)) ui.error(error.message || '保存编译设置失败。');
  }
}
</script>

<template>
  <section class="compile-menu" aria-label="编译设置">
    <header>
      <el-icon aria-hidden="true"><Setting /></el-icon>编译设置
      <RouterLink :to="runtimeSettings(version)" @click="emit('close')">管理运行环境 <UiIcon name="right" /></RouterLink>
    </header>
    <h4>编译器</h4>
    <div class="engines" role="group" aria-label="编译引擎">
      <button v-for="(name, id) in engineNames" :key="id" type="button" :data-engine="id"
        :aria-pressed="engine === id" :disabled="locked || !available(runtime) || !runtime.engines.includes(id)"
        :title="runtime && !runtime.engines.includes(id) ? '当前版本未检测到 ' + name : name"
        @click="save({ engine: id })">{{ name }}</button>
    </div>
    <h4>TeX Live 版本</h4>
    <DesktopTexVersions :current-version="runtime?.version || version" :current-engine="engine" :locked="locked" @select="save" />
    <p v-if="problem" role="alert">{{ problem }} <button class="ghost" :disabled="tex.loading" @click="tex.load">重新检测</button></p>
    <p v-else-if="tex.loading || store.compileSettingsSaving" role="status">{{ tex.loading ? '正在检测运行环境…' : '正在保存编译设置…' }}</p>
    <button type="button" class="ghost desktop-python-manage" aria-haspopup="dialog" @click="openPythonPackages">
      <UiIcon name="code" />Python 依赖<span>项目脚本环境 <UiIcon name="right" /></span>
    </button>
  </section>
</template>

<style scoped>
.compile-menu { color: var(--fg); font-size: 12px; }
header { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 650; }
header a { display: inline-flex; align-items: center; gap: 2px; margin-left: auto; font-size: 12px; font-weight: 500; }
h4 { color: var(--fg-dim); font-size: 12px; font-weight: 500; margin: 14px 0 7px; }
.engines { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 3px; padding: 3px; background: var(--glass-inset); border-radius: 10px; border: 1px solid var(--glass-edge); }
.engines button { font-size: 12px; padding: 6px 0; border-color: transparent; background: transparent; border-radius: 7px; }
.engines button:hover:not(:disabled) { background: var(--bg-hover); }
.engines [aria-pressed="true"] { color: var(--on-accent); background: var(--accent); font-weight: 600; }
.engines [aria-pressed="true"]:hover:not(:disabled) { background: var(--accent-hover); }
p { margin: 10px 0 0; line-height: 1.6; color: var(--fg-dim); overflow-wrap: anywhere; }
p button { font-size: inherit; padding: 2px 5px; }
[role="alert"] { color: var(--danger); }
.desktop-python-manage { width: 100%; display: flex; align-items: center; gap: 6px; margin-top: 12px; padding: 10px 1px 4px; border-radius: 0; border-top: 1px solid var(--border); font-size: 12px; font-weight: 600; }
.desktop-python-manage span { margin-left: auto; font-weight: 400; color: var(--fg-dim); }
</style>
