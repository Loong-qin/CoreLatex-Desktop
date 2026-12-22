import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref } from 'vue';
import { api } from '../api.js';

export const engineNames = { pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' };
export const runtimeSettings = { name: 'settings', query: { tab: 'runtime' } };
export const installing = item => ['starting', 'downloading', 'extracting'].includes(item.download?.state);
export function available(item) {
  return item?.enabled && item.available && !installing(item) && item.engines.some(id => engineNames[id]);
}
export function versionLabel(item, compact = false) {
  if (!compact && item.label) return item.label;
  if (item.version === 'system') return item.detectedVersion ? `本机 ${item.detectedVersion}` : '本机 TeX';
  return (compact ? 'TeX ' : 'TeX Live ') + item.version;
}

export function useProjectTex(editor) {
  const tex = useDesktopTexStore();
  const engine = computed(() => editor.project?.compileEngine || 'pdflatex');
  const version = computed(() => editor.project?.texVersion || 'system');
  const runtime = computed(() => tex.runtimeFor(version.value));
  const problem = computed(() => {
    if (tex.error) return tex.error;
    if (!tex.desktop) return '';
    if (!available(runtime.value)) {
      return runtime.value?.error || `${versionLabel({ version: version.value })} 不可用，请安装或切换版本。`;
    }
    if (!runtime.value.engines.includes(engine.value)) {
      return `未检测到 ${engineNames[engine.value]}，请选择其他编译器或检查运行环境。`;
    }
    return '';
  });
  return { tex, engine, version, runtime, problem };
}

// The installation belongs to this computer. Project preferences live in each
// editor store and must never change when a different version finishes installing.
export const useDesktopTexStore = defineStore('desktop-tex', () => {
  const desktop = ref(null);
  const versions = ref([]);
  const loading = ref(false);
  const error = ref('');
  const removing = ref('');
  const busy = computed(() => !!removing.value || versions.value.some(installing));
  const controller = new AbortController();
  const options = { signal: controller.signal, cache: 'no-store' };
  const polls = new Map();

  // Older projects can pin the year of the built-in distribution explicitly.
  // An exact downloadable version takes precedence, matching resolveTexRuntime.
  function runtimeFor(version) {
    return versions.value.find(item => item.version === version)
      || versions.value.find(item => item.version === 'system' && item.detectedVersion === version);
  }

  function follow(item) {
    if (!installing(item)) return;
    polls.set(item, setTimeout(() => {
      polls.delete(item);
      void requestDownload(item, false);
    }, 1000));
  }

  async function load() {
    if (loading.value || removing.value || versions.value.some(item => item.download?.state === 'starting')) return;
    loading.value = true;
    error.value = '';
    try {
      const result = await api.get('/api/tex/runtimes', options);
      if (!Array.isArray(result?.desktop?.engines)) throw new Error('没有读取到本地组件信息。');
      desktop.value = result.desktop;
      versions.value = (result.versions || []).map(item => ({
        ...item,
        engines: item.engines ?? (item.version === 'system' ? result.desktop.engines : []),
      }));
    } catch (e) {
      desktop.value = null;
      versions.value = [];
      error.value = e.message || '读取本地组件失败。';
    } finally {
      loading.value = false;
      polls.forEach(clearTimeout);
      polls.clear();
      if (!controller.signal.aborted) versions.value.forEach(follow);
    }
  }

  async function requestDownload(item, start) {
    if (!item.downloadable || item.version === 'system' || !versions.value.includes(item)) return;
    if (start) {
      if (loading.value || busy.value || item.installed || item.available) return;
      item.download = { state: 'starting' };
    }
    const url = `/api/tex/runtimes/${encodeURIComponent(item.version)}/download`;
    try {
      const result = start ? await api.post(url, {}, options) : await api.get(url, options);
      if (controller.signal.aborted || !versions.value.includes(item)) return;
      if (!['idle', 'downloading', 'extracting', 'ready', 'error'].includes(result?.state)) {
        throw new Error('未能读取下载状态，请重新检测。');
      }
      item.download = result;
      if (result.state === 'ready') await load();
      else follow(item);
    } catch (e) {
      if (!controller.signal.aborted) item.download = { state: 'error', error: e.message || '下载失败，请重试。' };
    }
  }

  async function uninstall(item) {
    if (busy.value || loading.value || !item.installed || !item.downloadable
      || item.version === 'system' || !versions.value.includes(item)) return;
    removing.value = item.version;
    try {
      await api.del(`/api/tex/runtimes/${encodeURIComponent(item.version)}`);
    } finally {
      removing.value = '';
    }
    await load();
  }
  onScopeDispose(() => {
    controller.abort();
    polls.forEach(clearTimeout);
    polls.clear();
  });

  return { desktop, versions, loading, error, busy, removing, runtimeFor, load, uninstall, download: item => requestDownload(item, true) };
});
