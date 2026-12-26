import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { defineStore } from 'pinia';
import { api } from '../api.js';

export const updateSettings = { name: 'settings', query: { tab: 'updates' } };
const endpoint = '/api/desktop/updates';
const checkInterval = 6 * 60 * 60 * 1000;
const visitCacheDuration = 5 * 60 * 1000;
const installAckTimeout = 120_000;
const validStates = ['idle', 'checking', 'current', 'available', 'downloading', 'ready', 'error'];

// The desktop service persists the last known release and the installer. Keep
// observing it across route changes, including while a project is in KeepAlive.
export const useDesktopUpdatesStore = defineStore('desktop-updates', () => {
  const info = shallowRef({ state: 'idle', currentVersion: '', available: false });
  const pending = ref('');
  const requestError = ref('');
  const viewing = ref(false);
  const available = computed(() => info.value.available && !!info.value.latestVersion
    && info.value.latestVersion !== info.value.currentVersion);
  const checking = computed(() => pending.value === 'check' || info.value.state === 'checking');
  const downloading = computed(() => info.value.state === 'downloading');
  const installing = computed(() => pending.value === 'install');
  const ready = computed(() => !installing.value && available.value && info.value.state === 'ready');
  // On an offline restart the service has a version number, but still needs
  // the release metadata before it can accept a download.
  const cachedOnly = computed(() => available.value && !info.value.total
    && ['idle', 'checking', 'error'].includes(info.value.state));
  const error = computed(() => requestError.value || info.value.error || '');
  let poll, interval, active, command, retry, installHost, installTimeout;
  let freshUntil = 0;
  let failures = 0;
  let stopped = false;

  // A cancel command takes precedence over any outstanding progress read.
  async function request(action = '') {
    clearTimeout(poll);
    active?.abort();
    const controller = active = new AbortController();
    const options = { signal: controller.signal, cache: 'no-store' };
    const timeout = setTimeout(() => controller.abort(), action === 'check' ? 45_000 : 10_000);
    try {
      const result = action
        ? await api.post(endpoint + '/' + action, {}, options)
        : await api.get(endpoint, options);
      if (active !== controller) return;
      if (!validStates.includes(result?.state) || !result.currentVersion || typeof result.available !== 'boolean') {
        throw new Error('未能读取版本信息，请重试。');
      }
      if ((action === 'check' || info.value.state === 'checking') && !result.error
        && ['current', 'available', 'ready'].includes(result.state)) {
        freshUntil = Date.now() + visitCacheDuration;
      }
      info.value = result;
      requestError.value = '';
    } catch (e) {
      if (active !== controller) return;
      // A transport failure must not clear a badge, progress or a ready installer.
      requestError.value = controller.signal.aborted ? '获取更新状态超时，请重试。'
        : e instanceof TypeError ? '暂时无法连接更新服务，请重试。' : e.message || '获取更新状态失败，请重试。';
    } finally {
      clearTimeout(timeout);
      if (active === controller) {
        active = null;
        if (downloading.value || info.value.state === 'checking') {
          poll = setTimeout(() => request(), requestError.value ? 4_000 : 1_000);
        }
      }
    }
  }

  function run(action) {
    if (stopped || pending.value) return command;
    pending.value = action;
    requestError.value = '';
    command = (async () => {
      // Restore a persisted badge before waiting for a network check. A running
      // download or check is already being observed by the progress timer.
      if (action === 'check' && !info.value.currentVersion) await request();
      if (stopped || (action === 'check' && (downloading.value || info.value.state === 'checking'))) return;
      await request(action);
    })().finally(() => {
      if (action === 'check' && !stopped) {
        clearTimeout(retry);
        if (error.value) {
          const minutes = [2, 10, 30][failures++];
          if (minutes) retry = setTimeout(check, minutes * 60_000);
        } else failures = 0;
      }
      pending.value = '';
      command = null;
    });
    return command;
  }
  function check() { return run('check'); }
  function checkOnVisit() {
    if (error.value || Date.now() >= freshUntil) return check();
  }
  function download() {
    if (available.value && !cachedOnly.value && !checking.value && !downloading.value && !ready.value) return run('download');
  }
  function cancel() {
    if (downloading.value) return run('cancel');
  }

  function stopWaitingForHost() {
    clearTimeout(installTimeout);
    installHost?.removeEventListener?.('message', onInstallMessage);
    installHost = null;
  }
  async function resumeAfterInstall() {
    if (stopped || !installing.value) return;
    stopWaitingForHost();
    pending.value = 'status';
    // Verification may have invalidated the file. Keep the version badge,
    // but don't offer the old installer if reading local status fails.
    info.value = { ...info.value, state: 'idle', received: 0, total: 0, error: '' };
    await request();
    pending.value = '';
  }
  function onInstallMessage({ data }) {
    if (data === 'install-update-started') clearTimeout(installTimeout);
    if (data === 'install-update-cancelled') void resumeAfterInstall();
  }
  async function install(confirm) {
    if (stopped || pending.value || !ready.value) return;
    const host = window.chrome?.webview;
    if (typeof host?.postMessage !== 'function') {
      requestError.value = '请在 CoreLatex 桌面应用内安装更新，或前往 GitHub 发布页手动下载。';
      return;
    }
    const release = info.value;
    const version = release.latestVersion;
    pending.value = 'confirm';
    requestError.value = '';
    try {
      if (!await confirm(version) || stopped) return;
      if (!ready.value || info.value !== release || info.value.latestVersion !== version) {
        requestError.value = '更新状态已变化，请重新确认要安装的版本。';
        return;
      }
      pending.value = 'install';
      clearTimeout(retry);
      clearTimeout(poll);
      installHost = host;
      host.addEventListener?.('message', onInstallMessage);
      // Older hosts don't acknowledge the intent. Once acknowledged, only
      // the host can release the lock, even during a long save or warning.
      installTimeout = setTimeout(resumeAfterInstall, installAckTimeout);
      host.postMessage('install-update');
    } catch {
      stopWaitingForHost();
      pending.value = '';
      requestError.value = '无法启动安装程序，请重试或前往 GitHub 发布页手动下载。';
    } finally {
      if (pending.value === 'confirm') pending.value = '';
    }
  }

  function start() {
    if (interval != null) return;
    stopped = false;
    window.addEventListener('online', check);
    interval = window.setInterval(check, checkInterval);
    void check();
  }
  function stop() {
    stopped = true;
    window.removeEventListener('online', check);
    window.clearInterval(interval);
    interval = null;
    clearTimeout(poll);
    clearTimeout(retry);
    stopWaitingForHost();
    if (installing.value) pending.value = '';
    active?.abort();
    active = null;
  }
  onScopeDispose(stop);
  return { info, available, cachedOnly, checking, downloading, ready, installing, pending, error, viewing,
    start, stop, check, checkOnVisit, download, cancel, install };
});
