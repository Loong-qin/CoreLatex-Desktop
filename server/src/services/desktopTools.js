import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { HttpError } from '../util.js';
import { desktopPaths, desktopCapabilities, toolsRoot } from './desktopToolchain.js';
import { directory } from './desktopPackageTools.js';
import { bumpRuntimeResourceRevision } from './runtimeEnvironment.js';
import { downloadVerified, extractZip } from './desktopDownloads.js';
import assets from './desktopAssets.json' with { type: 'json' };

const jobs = new Map();
const tools = ['python', 'poppler'];
export function toolsBusy() {
  return [...jobs.values()].some(job => ['downloading', 'extracting'].includes(job.state));
}
export function toolState(name, paths = desktopPaths()) {
  if (!tools.includes(name)) throw new HttpError(400, '请选择 Python 或 Poppler。');
  const total = assets[name].bytes;
  if (desktopCapabilities(paths)[name]) return { total, received: total, state: 'ready', error: '' };
  return { total, received: 0, state: 'idle', error: '', ...jobs.get(name) };
}
export function toolStatuses(paths) {
  return Object.fromEntries(tools.map(name => [name, toolState(name, paths)]));
}
async function installTool(name, job) {
  const root = directory(directory(DATA_DIR, 'runtime'), 'tools');
  const dest = directory(root, name, false);
  if (root !== toolsRoot || fs.existsSync(dest)) throw new HttpError(409, '目标目录已存在，请检查该组件的文件是否完整。');
  const scratch = fs.mkdtempSync(path.join(root, '.install-'));
  const archive = path.join(scratch, 'tool.zip');
  const stage = path.join(scratch, name);
  try {
    await downloadVerified(assets[name], archive, job);
    job.state = 'extracting';
    await extractZip(archive, stage);
    const files = name === 'python' ? ['python.exe', 'python313.zip', 'Lib/site-packages/.corelatex-wheels']
      : ['Library/bin/pdftoppm.exe', 'Library/bin/pdfinfo.exe'];
    if (!files.every(file => fs.statSync(path.join(stage, file), { throwIfNoEntry: false })?.isFile()))
      throw new HttpError(422, '工具包不完整，请重新下载。');
    fs.renameSync(stage, dest);
    try { bumpRuntimeResourceRevision(); }
    catch (error) { fs.renameSync(dest, stage); throw error; }
    jobs.delete(name);
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
export function startTool(name) {
  const job = toolState(name);
  if (!['idle', 'error'].includes(job.state)) return job;
  Object.assign(job, { state: 'downloading', received: 0, error: '' });
  jobs.set(name, job);
  installTool(name, job).catch(e => {
    job.state = 'error';
    job.error = e instanceof HttpError ? e.message : '安装失败，请检查下载连接、数据目录权限和磁盘空间后重试。';
  });
  return { ...job };
}
