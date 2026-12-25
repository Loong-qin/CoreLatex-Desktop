<script setup>
import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import { ArrowDown, Download, Refresh, Search } from '@element-plus/icons-vue';
import { api } from '../api.js';
import { versionLabel } from '../stores/desktopTex.js';
import { useUiStore } from '../stores/ui.js';

const props = defineProps({ versions: { type: Array, required: true }, preferredVersion: String, pythonReady: Boolean });
const ui = useUiStore();
const available = computed(() => props.versions.filter(item => item.enabled && item.available));
const selected = ref(props.preferredVersion || 'system');
const runtime = computed(() => available.value.find(item => item.version === selected.value)
  ?? available.value.find(item => item.version === 'system') ?? available.value[0]);
const installed = shallowRef([]);
const matches = shallowRef([]);
const matchCount = ref(0);
const root = ref('');
const query = ref('');
const searched = ref('');
const error = ref('');
const notice = ref('');
const phase = ref('');
const installing = ref(false);
const pendingNames = ref([]);
const locked = computed(() => installing.value || ['install', 'remove'].includes(phase.value));
const busy = computed(() => locked.value || !!phase.value);
const names = computed(() => [...new Set(query.value.split(/[\s,，、;；]+/u).filter(Boolean))]);
const installedNames = computed(() => new Set(installed.value.map(pkg => pkg.name)));
const requested = computed(() => names.value.filter(name => !installedNames.value.has(name)));
const installHint = computed(() => {
  if (requested.value.length > 50) return '每次最多安装 50 个宏包，请分批安装。';
  if (requested.value.some(name => !/^[A-Za-z0-9][A-Za-z0-9+_.-]{0,99}$/.test(name))) {
    return '直接安装需要完整的 TeX Live 宏包名。';
  }
  return '';
});
// A file or partial name can find a package without being its installable name.
const canInstall = computed(() => props.pythonReady && !busy.value && requested.value.length && !installHint.value &&
  (!searched.value || matches.value.some(pkg => pkg.name === searched.value && !pkg.installed && pkg.installable !== false)));
const pageSize = 8;
const pages = reactive({ results: 1, managed: 1, bundled: 1 });
const showBundled = ref(false);
const groups = computed(() => {
  const terms = names.value.map(name => name.toLowerCase());
  const local = terms.length ? installed.value.filter(pkg =>
    terms.some(term => pkg.name.toLowerCase().includes(term))) : installed.value;
  const managed = local.filter(pkg => pkg.managed);
  const bundled = local.filter(pkg => !pkg.managed);
  return [
    ...(searched.value ? [{ id: 'results', label: '搜索结果', items: matches.value, total: matchCount.value, empty: '没有匹配的宏包，请检查包名。' }] : []),
    { id: 'managed', label: '额外安装', items: managed, empty: terms.length ? '没有匹配的额外宏包。' : '此版本还没有额外安装的宏包。' },
    { id: 'bundled', label: '发行版自带', items: bundled, empty: '没有匹配的内置宏包。' },
  ];
});
function pageItems(group) {
  const first = (pages[group.id] - 1) * pageSize;
  return group.items.slice(first, first + pageSize);
}

let controller;
let poll;
function stopFollowing() {
  clearTimeout(poll);
  controller?.abort();
}
function resetSearch() {
  searched.value = '';
  matches.value = [];
  matchCount.value = 0;
  pages.results = pages.managed = pages.bundled = 1;
}
watch(query, () => {
  resetSearch();
  notice.value = '';
  showBundled.value = !!query.value.trim();
  if (phase.value === 'search') {
    stopFollowing();
    phase.value = '';
  }
});

// Only explicit searches send a query. The initial read, refresh and ongoing
// installation checks use the local inventory, including work started by an agent.
async function request(action, payload) {
  if (!runtime.value || phase.value || (installing.value && action !== 'poll')) return;
  if (!props.pythonReady && (action === 'install' || action === 'search')) return;
  stopFollowing();
  controller = new AbortController();
  const { signal } = controller;
  const options = { signal, cache: 'no-store' };
  const url = '/api/tex/runtimes/' + encodeURIComponent(runtime.value.version) + '/packages';
  phase.value = action;
  error.value = notice.value = '';
  try {
    if (action === 'remove') {
      if (!payload.managed || payload.requiredBy?.length) return;
      const accepted = await ui.confirm(
        '确定从 ' + versionLabel(runtime.value) + ' 卸载 ' + payload.name + ' 吗？使用这个宏包的项目可能无法编译。',
        '卸载宏包', { confirmText: '卸载' },
      );
      if (signal.aborted || !accepted) return;
      await api.del(url + '/' + encodeURIComponent(payload.name));
      if (signal.aborted) return;
      resetSearch();
    }
    let result;
    if (action === 'install') {
      if (!payload.length) return;
      pendingNames.value = payload;
      result = await api.post(url, { names: payload }, options);
      if (signal.aborted) return;
      if (!['installing', 'ready', 'error'].includes(result?.state)) throw new Error('未能读取安装状态，请刷新列表。');
      if (result.state === 'ready' && !Array.isArray(result.installed)) result = await api.get(url, options);
    } else {
      const suffix = action === 'search' ? '?q=' + encodeURIComponent(payload) : '';
      result = await api.get(url + suffix, options);
    }
    if (signal.aborted) return;
    if (Array.isArray(result.installed)) installed.value = result.installed;
    else if (!['installing', 'error'].includes(result.state)) throw new Error('未能读取本地宏包，请刷新列表。');
    if (typeof result.root === 'string') root.value = result.root;
    if (action === 'search') {
      matches.value = result.matches || [];
      matchCount.value = Math.max(result.total || 0, matches.value.length);
      searched.value = payload;
      pages.results = 1;
    }
    for (const group of groups.value) {
      pages[group.id] = Math.min(pages[group.id], Math.max(1, Math.ceil(group.items.length / pageSize)));
    }
    if (result.state === 'error') throw new Error(result.error || '宏包安装失败，请重试。');
    installing.value = result.state === 'installing';
    if (installing.value) {
      poll = setTimeout(() => void request('poll'), 1000);
    } else if (pendingNames.value.length) {
      const missing = pendingNames.value.filter(name => !installedNames.value.has(name));
      if (missing.length) throw new Error('未能确认 ' + missing.join('、') + ' 已安装，请刷新本地列表。');
      notice.value = '已安装 ' + pendingNames.value.join('、');
      pendingNames.value = [];
      resetSearch();
    } else if (action === 'remove') {
      if (installedNames.value.has(payload.name)) throw new Error(payload.name + ' 仍在本地列表中，请刷新后重试。');
      notice.value = '已卸载 ' + payload.name;
    }
  } catch (e) {
    if (signal.aborted) return;
    installing.value = false;
    pendingNames.value = [];
    error.value = e.message || '宏包操作失败，请重试。';
  } finally {
    if (!signal.aborted) phase.value = '';
  }
}
function search() {
  if (names.value.length === 1 && !busy.value) void request('search', names.value[0]);
}
watch(() => runtime.value?.version, version => {
  stopFollowing();
  selected.value = version ?? '';
  phase.value = root.value = query.value = error.value = notice.value = '';
  installing.value = showBundled.value = false;
  installed.value = pendingNames.value = [];
  resetSearch();
  if (version) void request('load');
}, { immediate: true });
onBeforeUnmount(stopFollowing);
</script>

<template>
  <section class="desktop-packages" aria-label="TeX 宏包管理">
    <div class="package-heading">
      <h3>TeX 宏包管理</h3>
      <template v-if="runtime">
        <el-select v-model="selected" aria-label="管理宏包的 TeX Live 版本" :disabled="locked">
          <el-option v-for="item in available" :key="item.version" :value="item.version" :label="versionLabel(item)" />
        </el-select>
        <el-button :icon="Refresh" :loading="phase === 'load'" :disabled="busy" @click="request('load')">刷新列表</el-button>
      </template>
    </div>
    <p v-if="!runtime">安装可用的 TeX Live 版本后，即可在这里管理宏包。</p>
    <template v-else>
      <p v-if="pythonReady">输入包名可筛选本地列表，也可以按包名或文件名联网搜索。直接安装多个宏包时，用空格或逗号分隔包名。</p>
      <p v-else>可按包名筛选本地列表。联网搜索和安装宏包需先在上方安装 Python。</p>
      <form class="package-form" @submit.prevent="search">
        <el-input v-model="query" aria-label="宏包名称" placeholder="输入宏包名，如 cleveref、siunitx" clearable />
        <el-button :icon="Search" native-type="submit" :loading="phase === 'search'" :disabled="!pythonReady || busy || names.length !== 1">搜索</el-button>
        <el-button type="primary" :icon="Download" class="package-install" :disabled="!canInstall"
          @click="request('install', requested)">
          {{ names.length && !requested.length ? '已安装' : requested.length > 1 ? '安装 ' + requested.length + ' 个宏包' : '安装' }}
        </el-button>
      </form>
      <div v-if="installing || phase === 'install'" class="package-progress" role="status">
        正在安装{{ pendingNames.length ? ' ' + pendingNames.join('、') : '宏包' }}…
        <progress aria-label="宏包安装进度" />
      </div>
      <p v-else-if="phase === 'load'" role="status">正在读取本地宏包…</p>
      <p v-else-if="error" role="alert">{{ error }}</p>
      <p v-else-if="installHint" role="status">{{ installHint }}</p>
      <p v-else-if="notice" role="status">{{ notice }}</p>
      <div v-if="phase !== 'load' || installed.length" class="package-groups">
        <section v-for="group in groups" :key="group.id" :class="'packages-' + group.id" :aria-label="group.label">
          <button v-if="group.id === 'bundled'" type="button" class="bundled-toggle" :aria-expanded="showBundled" @click="showBundled = !showBundled">
            <el-icon aria-hidden="true"><ArrowDown /></el-icon>{{ group.label }}（{{ group.items.length }}）<span>只读</span>
          </button>
          <h4 v-else>{{ group.label }}（{{ group.total ?? group.items.length }}）</h4>
          <template v-if="group.id !== 'bundled' || showBundled">
            <p v-if="group.total > group.items.length" class="empty-packages">仅显示前 {{ group.items.length }} 个结果，请输入更完整的名称缩小范围。</p>
            <p v-if="!group.items.length" class="empty-packages">{{ group.empty }}</p>
            <ul v-else>
              <li v-for="pkg in pageItems(group)" :key="pkg.name" class="package-row">
                <div>
                  <strong>{{ pkg.name }}</strong>
                  <span v-if="pkg.revision" class="revision">r{{ pkg.revision }}</span>
                  <span v-else-if="pkg.version" class="revision">{{ pkg.version }}</span>
                  <p v-if="pkg.description">{{ pkg.description }}</p>
                  <p v-if="group.id === 'managed' && pkg.requiredBy?.length">被 {{ pkg.requiredBy.join('、') }} 使用，请先卸载依赖它的宏包。</p>
                  <details v-if="group.id === 'managed' && pkg.dependencies?.length">
                    <summary>依赖 {{ pkg.dependencies.length }} 个宏包</summary>{{ pkg.dependencies.join('、') }}
                  </details>
                </div>
                <template v-if="group.id === 'results'">
                  <span v-if="pkg.installed || installedNames.has(pkg.name)">已安装</span>
                  <span v-else-if="pkg.installable === false" title="此宏包可能需要额外的平台工具、脚本或配置。">无法单独安装</span>
                  <el-button v-else size="small" :aria-label="'安装 ' + pkg.name" :disabled="busy" @click="request('install', [pkg.name])">安装</el-button>
                </template>
                <el-button v-else-if="group.id === 'managed'" text type="danger" size="small" :aria-label="'卸载 ' + pkg.name"
                  :disabled="busy || !!pkg.requiredBy?.length" @click="request('remove', pkg)">卸载</el-button>
              </li>
            </ul>
            <el-pagination v-if="group.items.length > pageSize" v-model:current-page="pages[group.id]" size="small"
              :aria-label="group.label + '分页'" layout="prev, pager, next" :pager-count="5" :page-size="pageSize" :total="group.items.length" />
          </template>
        </section>
      </div>
      <details v-if="root" class="package-root"><summary>宏包安装位置</summary><code>{{ root }}</code></details>
    </template>
  </section>
</template>

<style scoped>
.desktop-packages {
  container-type: inline-size;
  border-top: 1px solid var(--border);
  padding: 20px 0 6px;
  font-size: 12px;
}
.package-heading, .package-form, .package-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.package-heading, .package-form { flex-wrap: wrap; }
.package-heading h3 { font-size: 14px; margin: 0 auto 0 0; }
.package-heading .el-select { width: min(230px, 100%); }
.package-form { margin-top: 14px; }
.package-form .el-input { flex: 1 1 180px; min-width: 0; }
.package-form .el-button { margin: 0; }
p, details, .package-progress { color: var(--fg-dim); line-height: 1.65; margin: 8px 0 0; overflow-wrap: anywhere; }
.package-progress progress { display: block; width: 100%; height: 7px; margin-top: 6px; accent-color: var(--accent); }
[role="alert"] { color: var(--danger); }
.package-groups { margin-top: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--glass-inset); }
.package-groups section { padding: 0 14px; }
.package-groups section + section { border-top: 1px solid var(--border); }
h4, .bundled-toggle { margin: 0; padding: 12px 0; color: var(--fg); font-size: 12px; font-weight: 600; }
.bundled-toggle { display: flex; align-items: center; gap: 6px; width: 100%; background: transparent; border: none; }
.bundled-toggle:hover:not(:disabled) { background: transparent; text-decoration: underline; }
.bundled-toggle[aria-expanded="false"] .el-icon { transform: rotate(-90deg); }
.bundled-toggle span { color: var(--fg-dim); font-size: 11px; font-weight: 500; }
.empty-packages { margin: 0; padding-bottom: 13px; }
ul { list-style: none; padding: 0; margin: 0; }
.package-row { justify-content: space-between; padding: 10px 0; border-top: 1px solid var(--border); }
.package-row > div { min-width: 0; overflow-wrap: anywhere; }
.package-row > span { flex: none; color: var(--fg-dim); }
.package-row strong, code { font-family: var(--mono); user-select: text; }
.revision { color: var(--fg-muted); font-size: 11px; margin-left: 8px; }
.package-row p, .package-row details { margin-top: 4px; }
summary { cursor: pointer; }
summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.el-pagination { justify-content: flex-end; max-width: 100%; overflow-x: auto; padding: 4px 0 11px; }
.package-root { margin-top: 10px; }
@container (max-width: 520px) {
  .package-heading h3, .package-form .el-input { flex-basis: 100%; }
  .package-heading .el-select { flex: 1 1 140px; min-width: 0; }
  .package-heading, .package-form { gap: 8px; }
  .package-form .el-button { flex: 1 0 auto; }
  .package-groups section { padding-inline: 10px; }
  .el-pagination { justify-content: flex-start; }
}
@container (max-width: 280px) {
  .package-heading .el-select, .package-heading .el-button { flex-basis: 100%; }
  .package-form .el-button { padding-inline: 9px; }
}
</style>
