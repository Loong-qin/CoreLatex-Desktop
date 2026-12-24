<script setup>
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { Download, Refresh } from '@element-plus/icons-vue';
import { api } from '../../api.js';
import { useEditorStore } from '../../stores/editor.js';
import { useDesktopTexStore } from '../../stores/desktopTex.js';
import { useUiStore } from '../../stores/ui.js';
import DesktopToolInstall from '../DesktopToolInstall.vue';

// This component belongs to the project, outside the transient compiler menu.
// Closing the dialog does not interrupt an installation or send it twice.
const store = useEditorStore();
const tex = useDesktopTexStore();
const python = computed(() => tex.tools.python);
const ui = useUiStore();
const { projectId, projectVersion } = store;
const endpoint = `/api/projects/${encodeURIComponent(projectId)}/python/packages`;
const controller = new AbortController();
const options = { signal: controller.signal, cache: 'no-store' };
const current = () => !controller.signal.aborted && store.isCurrentProject(projectId, projectVersion);
const installed = ref([]);
const root = ref('');
const input = ref('');
const filter = ref('');
const busy = ref('');
const error = ref('');
const output = ref('');
const names = computed(() => [...new Set(input.value.split(/[\s,，、]+/).filter(Boolean))]);
const canInstall = computed(() => !store.readOnly && !busy.value && names.value.length > 0 && names.value.length <= 20);
const matches = computed(() => {
  const term = filter.value.trim().toLowerCase();
  return installed.value.filter(pkg => pkg.name.toLowerCase().includes(term));
});

async function refresh() {
  const result = await api.get(endpoint, options);
  if (!current()) return;
  if (!Array.isArray(result?.installed)) throw new Error('未能读取此项目的 Python 依赖，请刷新列表。');
  root.value = result.root || '';
  installed.value = [...result.installed].sort((a, b) =>
    Number(!!b.managed) - Number(!!a.managed) || a.name.localeCompare(b.name));
}

async function request(action, pkg) {
  if (!python.value?.available || busy.value || !current()) return;
  if (action === 'install' && !canInstall.value) return;
  if (action === 'remove' && (store.readOnly || !pkg.managed || pkg.bundled || pkg.requiredBy?.length)) return;
  busy.value = action;
  error.value = '';
  try {
    if (action === 'remove') {
      const ok = await ui.confirm(`从「${store.project.name}」卸载 ${pkg.name}？依赖它的项目脚本可能无法运行。`, '卸载 Python 依赖', { confirmText: '卸载' });
      if (!ok || !current() || store.readOnly) return;
    }
    if (action !== 'load') {
      output.value = '';
      const result = action === 'install'
        ? await api.post(endpoint, { names: names.value }, options)
        : await api.del(endpoint + '/' + encodeURIComponent(pkg.name));
      if (!current()) return;
      if (action === 'install') input.value = '';
      filter.value = '';
      output.value = result?.output || (result?.changed ? '已更新本项目的 Python 依赖。' : '依赖没有变化。');
    }
    await refresh();
  } catch (e) {
    if (current()) error.value = e.message || 'Python 依赖操作失败，请重试。';
  } finally {
    if (current()) busy.value = '';
  }
}

watch([() => store.pythonPackagesOpen, () => python.value?.available], ([open, available]) => {
  if (!open) return;
  if (!tex.desktop && !tex.error) void tex.load();
  if (available && !busy.value) {
    filter.value = '';
    void request('load');
  }
}, { immediate: true });
onDeactivated(() => { if (current()) store.pythonPackagesOpen = false; });
onBeforeUnmount(() => controller.abort());
</script>

<template>
  <el-dialog v-model="store.pythonPackagesOpen" title="Python 依赖" width="min(600px, calc(100vw - 32px))"
    append-to-body align-center :close-on-click-modal="false" destroy-on-close>
    <section v-if="!python?.available" class="python-packages" aria-label="安装 Python">
      <template v-if="python">
        <p>安装 Python 后即可管理此项目的依赖。</p>
        <DesktopToolInstall :item="python" />
      </template>
      <template v-else-if="tex.error">
        <p role="alert">{{ tex.error }}</p>
        <el-button :icon="Refresh" :disabled="tex.loading" @click="tex.load">重新检测</el-button>
      </template>
      <p v-else role="status">正在检测 Python…</p>
    </section>
    <section v-else class="python-packages" aria-label="项目 Python 依赖" :aria-busy="!!busy">
      <p>「{{ store.project?.name }}」的工作区脚本共用这个隔离环境。额外安装的包仅供本项目使用。</p>
      <code v-if="root" class="environment-path">{{ root }}</code>
      <form v-if="!store.readOnly" @submit.prevent="request('install')">
        <div class="line">
          <el-input v-model="input" aria-label="Python 包名" placeholder="例如 numpy pandas 或 requests==2.32.3"
            autocomplete="off" :disabled="!!busy" clearable />
          <el-button type="primary" native-type="submit" :icon="Download" :loading="busy === 'install'" :disabled="!canInstall">
            {{ busy === 'install' ? '安装中' : '安装' }}
          </el-button>
        </div>
        <small :class="{ invalid: names.length > 20 }">用空格或逗号分隔多个包名，每次最多安装 20 个。</small>
      </form>
      <p v-if="busy" role="status">{{ busy === 'install' ? '正在下载并安装，可能需要几分钟。' : busy === 'remove' ? '正在卸载…' : '正在读取项目依赖…' }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <pre v-if="output" role="status">{{ output }}</pre>
      <div class="line">
        <strong>已安装 {{ installed.length }}</strong>
        <el-input v-if="installed.length > 8" v-model="filter" size="small" aria-label="筛选已安装的 Python 包" placeholder="筛选已安装的包" clearable />
        <el-button text :icon="Refresh" :disabled="!!busy" @click="request('load')">刷新</el-button>
      </div>
      <div class="package-list">
        <div v-for="pkg in matches" :key="pkg.name" class="package-row" :data-package="pkg.name">
          <div>
            <strong>{{ pkg.name }}</strong> <code>{{ pkg.version }}</code>
            <small v-if="pkg.requiredBy?.length">被 {{ pkg.requiredBy.join('、') }} 依赖</small>
          </div>
          <span v-if="pkg.bundled || !pkg.managed">内置</span>
          <button v-else-if="!store.readOnly" type="button" class="ghost small" :disabled="!!busy || !!pkg.requiredBy?.length"
            :aria-label="'卸载 ' + pkg.name" @click="request('remove', pkg)">卸载</button>
        </div>
        <p v-if="!matches.length && !busy && !error">{{ filter.trim() ? '没有匹配的包。' : '还没有安装 Python 包。' }}</p>
      </div>
    </section>
  </el-dialog>
</template>

<style scoped>
.python-packages { display: flex; flex-direction: column; gap: 10px; max-height: 68vh; overflow-y: auto; color: var(--fg); font-size: 13px; }
p, pre, code, small { margin: 0; line-height: 1.55; overflow-wrap: anywhere; }
p, code, small, .package-row span { color: var(--fg-dim); font-size: 12px; }
small { display: block; margin-top: 4px; }
code, pre, [role="alert"] { user-select: text; }
.environment-path, pre, [role="alert"] { border-radius: 8px; padding: 8px 10px; background: var(--glass-inset); }
pre, [role="alert"] { white-space: pre-wrap; overflow-y: auto; min-height: 36px; max-height: 110px; font-size: 12px; }
[role="alert"], .invalid { color: var(--danger); }
.line, .package-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.line strong, .package-row > span, .package-row button { flex: none; }
.package-list { min-height: 64px; max-height: 32vh; overflow-y: auto; scrollbar-width: thin; }
.package-row { padding: 9px 4px; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
.package-row code { margin-left: 5px; }
</style>
