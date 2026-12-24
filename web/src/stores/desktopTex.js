import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref } from 'vue';
import { api } from '../api.js';

export const engineNames = { pdflatex: 'pdfLaTeX', xelatex: 'XeLaTeX', lualatex: 'LuaLaTeX' };
const toolNames = { python: 'Python', poppler: 'Poppler' };
const systemYear = '2025';
export const runtimeSettings = texVersion => ({ name: 'settings', query: { tab: 'runtime', texVersion } });
export const installing = item => ['starting', 'downloading', 'extracting'].includes(item.download?.state);
export function available(item) {
  return item?.enabled && item.available && !installing(item) && item.engines.some(id => engineNames[id]);
}
export function versionLabel({ version, detectedVersion }) {
  return 'TeX Live ' + (version === 'system' ? detectedVersion || systemYear : version);
}

export function useProjectTex(editor) {
  const tex = useDesktopTexStore();
  const engine = computed(() => editor.project?.compileEngine || 'pdflatex');
  const version = computed(() => editor.project?.texVersion || 'system');
  const runtime = computed(() => tex.runtimeFor(version.value));
  const problem = computed(() => {
    if (tex.error) return tex.error;
    if (!tex.desktop || (runtime.value?.downloadable && !runtime.value.installed)) return '';
    if (!available(runtime.value)) {
      return runtime.value?.error || `${versionLabel({ version: version.value })} 不可用，请安装或切换版本。`;
    }
    if (!runtime.value.engines.includes(engine.value)) {
      return `未检测到 ${engineNames[engine.value]}，请选择其他编译器或检查运行环境。`;
    }
    return '';
  });
  const ready = computed(() => !!available(runtime.value) && !problem.value);
  return { tex, engine, version, runtime, problem, ready };
}

// The installation belongs to this computer. Project preferences live in each
// editor store and must never change when a different version finishes installing.
export const useDesktopTexStore = defineStore('desktop-tex', () => {
  const desktop = ref(null);
  const versions = ref([]);
  const tools = ref({});
  const downloads = computed(() => [...versions.value, ...Object.values(tools.value)]);
  const loading = ref(false);
  const error = ref('');
  const removing = ref('');
  const busy = computed(() => !!removing.value || downloads.value.some(installing));
  const controller = new AbortController();
  const options = { signal: controller.signal, cache: 'no-store' };
  const polls = new Map();

  // A project can pin 2025 even before its first installation.
  // An exact downloadable version takes precedence, matching resolveTexRuntime.
  function runtimeFor(version) {
    return versions.value.find(item => item.version === version)
      || versions.value.find(item => item.version === 'system' && (item.detectedVersion || systemYear) === version);
  }

  function follow(item) {
    if (!installing(item)) return;
    polls.set(item, setTimeout(() => {
      polls.delete(item);
      void requestDownload(item, false);
    }, 1000));
  }

  async function load() {
    if (loading.value || removing.value || downloads.value.some(item => item.download?.state === 'starting')) return;
    loading.value = true;
    error.value = '';
    try {
      const result = await api.get('/api/tex/runtimes', options);
      if (!Array.isArray(result?.desktop?.engines)) throw new Error('没有读取到本地组件信息。');
      const { tools: states, ...env } = result.desktop;
      desktop.value = env;
      tools.value = Object.fromEntries(Object.entries(toolNames).map(([tool, name]) => {
        const download = states?.[tool];
        return [tool, { tool, name, download, downloadable: !!download,
          available: !!env[tool] || download?.state === 'ready' }];
      }));
      versions.value = (result.versions || []).map(item => ({
        ...item,
        engines: item.engines ?? (item.version === 'system' ? result.desktop.engines : []),
      }));
    } catch (e) {
      desktop.value = null;
      versions.value = [];
      tools.value = {};
      error.value = e.message || '读取本地组件失败。';
    } finally {
      loading.value = false;
      polls.forEach(clearTimeout);
      polls.clear();
      if (!controller.signal.aborted) downloads.value.forEach(follow);
    }
  }

  async function requestDownload(item, start) {
    if (!item.downloadable || !downloads.value.includes(item)) return;
    if (start) {
      if (loading.value || busy.value || item.installed || item.available) return;
      item.download = { state: 'starting' };
    }
    const url = item.tool ? `/api/desktop/tools/${item.tool}/download`
      : `/api/tex/runtimes/${encodeURIComponent(item.version)}/download`;
    try {
      const result = start ? await api.post(url, {}, options) : await api.get(url, options);
      if (controller.signal.aborted || !downloads.value.includes(item)) return;
      if (!['idle', 'starting', 'downloading', 'extracting', 'ready', 'error'].includes(result?.state)) {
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
    if (busy.value || loading.value || !item.installed || !item.downloadable || !versions.value.includes(item)) return;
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

  return { desktop, versions, tools, loading, error, busy, removing, runtimeFor, load, uninstall, download: item => requestDownload(item, true) };
});
