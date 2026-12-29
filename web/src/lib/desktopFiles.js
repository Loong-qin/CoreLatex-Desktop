import { shallowReactive } from 'vue';
import { api } from '../api.js';

// One serial write queue per project/path. A view may disappear while changing
// to Visual or closing a tab, but the queue lives until the final write settles.
export const collaboration = null;
export const commentTools = null;
const sessions = shallowReactive(new Map());
const closeHandlers = new Set();
const keyOf = (id, path) => `${encodeURIComponent(id)}/${encodeURIComponent(path)}`;
const matches = (file, projectId, path) =>
  (projectId == null || file.projectId === String(projectId)) && (path == null || file.path === path);
const filesFor = (projectId, path) => [...sessions.values()].filter(file => matches(file, projectId, path));

async function read(projectId, path, signal) {
  const response = await api.raw(`/api/projects/${projectId}/file?path=${encodeURIComponent(path)}&text=1`, {
    cache: 'no-store', signal,
  });
  const revision = response.headers.get('X-File-Revision');
  if (!revision) throw new Error('无法确认文件版本，请重新打开项目。');
  // Keep any UTF-8 BOM in the editor, just as Node's UTF-8 file reads do.
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer());
  return { revision, text };
}

function attach(projectId, path, snapshot) {
  const key = keyOf(projectId, path);
  let file = sessions.get(key);
  if (!file) {
    file = shallowReactive({
      key, projectId: String(projectId), path, ...snapshot, refs: 0, listeners: new Set(),
      dirty: false, saving: null, timer: null, generation: 0, error: '',
    });
    sessions.set(key, file);
  }
  file.refs++;
  return file;
}

function release(file) {
  if (!file.refs && !file.dirty && !file.saving && sessions.get(file.key) === file) {
    sessions.delete(file.key);
  }
}

function detach(file) {
  file.refs--;
  if (!file.refs && file.dirty) void save(file).catch(() => {});
  release(file);
}

// For a staged proposal only the baseline is on disk. An existing empty
// file must not match a proposal to create a file at the same path.
function matchesReview(file, review) {
  if (!file) return false;
  return review.proposalId != null
    ? !!file.missing === !!review.missing && file.text === review.base
    : file.text === review.current;
}

function change(file, text) {
  // New-file proposals have no disk revision. Only the review endpoint
  // may create the file, then a successful reload enables normal saves.
  if (file.missing || file.text === text) return;
  file.generation++;
  file.text = text;
  file.dirty = true;
  clearTimeout(file.timer);
  file.timer = setTimeout(() => { void save(file).catch(() => {}); }, 350);
}

function save(file) {
  clearTimeout(file.timer);
  if (file.saving) return file.saving;
  if (!file.dirty) return Promise.resolve();
  file.error = '';
  file.saving = (async () => {
    while (file.dirty) {
      const content = file.text;
      const result = await api.post(`/api/projects/${file.projectId}/files`, {
        path: file.path, content, overwrite: true, expectedRevision: file.revision,
      }, { signal: AbortSignal.timeout(15_000) });
      if (!result?.ok || !result.revision) throw new Error('没有收到保存确认。');
      file.revision = result.revision;
      file.dirty = file.text !== content;
    }
  })().catch(error => {
    file.error = error.status === 409
      ? '磁盘上的文件已更改。请下载当前草稿，再重新读取文件。'
      : error.message || '无法写入本地文件。';
    throw new Error(`${file.path} 保存失败。 ${file.error}`);
  }).finally(() => {
    file.saving = null;
    release(file);
  });
  return file.saving;
}

// Refresh after an AI edit, version restore or upload. Never feed a programmatic
// replacement back into the write queue or discard a keystroke during a GET.
async function reload(file, { discard = false } = {}) {
  if (file.saving || (file.dirty && !discard)) return;
  const generation = ++file.generation;
  const next = await read(file.projectId, file.path, AbortSignal.timeout(15_000));
  if (generation !== file.generation || sessions.get(file.key) !== file || file.saving) return;
  clearTimeout(file.timer);
  file.error = '';
  file.dirty = false;
  file.revision = next.revision;
  if (file.missing || next.text !== file.text) {
    file.missing = false;
    file.text = next.text;
    for (const notify of file.listeners) notify(file.text);
  }
  release(file);
}

function refresh(projectId, path) {
  return Promise.allSettled(filesFor(projectId, path).map(file => reload(file)));
}

export function pendingProjectEdits(projectId, signal, path) {
  const dirty = filesFor(projectId, path).filter(file => file.dirty || file.saving);
  if (!dirty.length) return null;
  // Cancelling a compile or preview must never cancel a file save.
  return Promise.all(dirty.map(save)).then(() => signal?.throwIfAborted());
}

async function flush(projectId) {
  // Closing the application must also cover edits made while the first batch
  // was in flight, including those in other cached project tabs.
  for (;;) {
    const pending = pendingProjectEdits(projectId);
    if (!pending) return;
    await pending;
  }
}

// File pickers supply Windows paths. An upload may replace an open document
// even if the spelling of its filename only differs in case.
async function upload(store, form, confirm) {
  const { projectId, projectVersion } = store;
  const current = () => store.isCurrentProject(projectId, projectVersion) && !store.readOnly;
  const normalize = path => path.replaceAll('\\', '/').toLowerCase();
  const targets = new Set(JSON.parse(form.get('paths')).map(normalize));
  const open = filesFor(projectId).filter(file => targets.has(normalize(file.path)));
  if (open.length && !await confirm(`上传将替换已打开的文件，包括「${open[0].path}」。请确认已保留需要的内容。`,
    '覆盖已打开的文件？', { confirmText: '确认覆盖', type: 'warning' })) return false;
  if (!current()) return false;
  await flush(projectId);
  if (!current()) return false;
  const result = await api.postForm(`/api/projects/${projectId}/upload`, form);
  if (!current()) return false;
  const saved = new Set(result.saved.map(normalize));
  if (store.activeFile && saved.has(normalize(store.activeFile))) store.previewVersion++;
  // reload skips dirty sessions and ignores a response if typing resumed.
  await Promise.all(filesFor(projectId).filter(file => saved.has(normalize(file.path))).map(file => reload(file)));
  return current();
}

function beforeClose(handler) {
  closeHandlers.add(handler);
  return () => closeHandlers.delete(handler);
}

async function flushAll() {
  // A failed settings check must still let every file finish writing.
  const results = await Promise.allSettled([flush(), ...Array.from(closeHandlers, handler => handler())]);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  await flush();
}

export const desktopFiles = {
  read, attach, detach, matchesReview, change, save, reload, refresh, flush, upload, beforeClose, flushAll,
  get: (projectId, path) => sessions.get(keyOf(projectId, path)),
  firstError: projectId => filesFor(projectId).find(file => file.error),
  isSaving: projectId => filesFor(projectId).some(file => file.dirty || file.saving),
};
