import { getToken } from '../api.js';
import { desktopFiles } from '#editor-files';
import { useUiStore } from '../stores/ui.js';

export function projectFileUrl(projectId, filePath, { download = false } = {}) {
  const token = getToken();
  return `/api/projects/${encodeURIComponent(String(projectId))}/file?path=${encodeURIComponent(filePath)}`
    + (download ? '&download=1' : '') + (token ? `&token=${encodeURIComponent(token)}` : '');
}

// Let the browser stream downloads to disk instead of buffering the entire
// archive, video or dataset in JavaScript memory first.
async function savedForDownload(projectId) {
  try {
    await desktopFiles.flush(projectId);
    return true;
  } catch (error) {
    useUiStore().error(error.message);
    return false;
  }
}

export async function downloadProjectFile(projectId, filePath) {
  if (desktopFiles && !await savedForDownload(projectId)) return;
  const anchor = document.createElement('a');
  anchor.href = projectFileUrl(projectId, filePath, { download: true });
  anchor.download = filePath.split('/').pop() || 'download';
  anchor.rel = 'noreferrer';
  anchor.click();
}

export async function downloadProjectExport(projectId, { includeWorkspace = false } = {}) {
  if (desktopFiles && !await savedForDownload(projectId)) return;
  const token = getToken();
  const query = new URLSearchParams();
  if (token) query.set('token', token);
  if (includeWorkspace) query.set('includeWorkspace', '1');
  const anchor = document.createElement('a');
  anchor.href = `/api/projects/${encodeURIComponent(String(projectId))}/export`
    + (query.size ? `?${query}` : '');
  anchor.download = '';
  anchor.rel = 'noreferrer';
  anchor.click();
}
