import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, DESKTOP } from '../config.js';
import { HttpError } from '../util.js';
import { RUNTIME_DIR } from './runtimeEnvironment.js';
import { desktopExecutable } from './desktopToolchain.js';
import { directory, execute, changeTree } from './desktopPackageTools.js';

const helper = fileURLToPath(new URL('./desktopPythonWheels.py', import.meta.url));
const changes = new Set();

export function managingPython() { return changes.size > 0; }

export function pythonProjectKey(projectId) {
  if (!['string', 'number'].includes(typeof projectId) || !/^[1-9]\d*$/.test(String(projectId)) ||
      !Number.isSafeInteger(Number(projectId))) throw new HttpError(400, '项目编号无效');
  return String(projectId);
}

export function pythonPackageRoot(projectId) {
  return path.join(RUNTIME_DIR, 'python', pythonProjectKey(projectId), 'site-packages');
}

// Keep dependencies across trash/restore. Only permanent deletion owns the
// numeric project directory, and it must not race an installation's swap.
export function purgeProjectPythonPackages(projectId) {
  if (!DESKTOP) return;
  const id = pythonProjectKey(projectId);
  const runtime = directory(DATA_DIR, 'runtime', false);
  const packages = directory(runtime, 'python', false);
  const root = directory(packages, id, false);
  if (changes.has(root)) throw new HttpError(409, '该项目的 Python 依赖正在更新，请稍后重试');
  fs.rmSync(root, { recursive: true, force: true });
}

function context(projectId) {
  const tree = pythonPackageRoot(projectId);
  if (!DESKTOP || process.platform !== 'win32') throw new HttpError(409, '仅适用于 Windows 桌面版');
  const runtime = process.env.CORELATEX_RUNTIME_DIR;
  if (!runtime || !path.isAbsolute(runtime)) throw new HttpError(503, '缺少桌面运行环境');
  const root = directory(directory(directory(DATA_DIR, 'runtime'), 'python'), String(projectId));
  directory(root, 'site-packages', false);
  const previous = directory(root, '.site-packages.previous', false);
  if (!fs.existsSync(tree) && fs.existsSync(previous)) fs.renameSync(previous, tree);
  return { root, tree, previous, python: desktopExecutable('python') };
}

// This trusted helper sees the bundled standard library and packaging only.
// It reads distribution metadata, never imports code from a project or wheel.
async function wheels(ctx, cwd, action, names = [], signal) {
  const output = await execute(ctx.python, ['-I', '-B', '-S', '-X', 'utf8', helper, action, ...names],
    cwd, signal, 10 * 60000);
  return JSON.parse(output);
}

export async function listPythonPackages(projectId) {
  const ctx = context(projectId);
  return { ...await wheels(ctx, ctx.root, 'list'), root: ctx.tree };
}

async function change(projectId, names, action, options) {
  const ctx = context(projectId);
  if (changes.has(ctx.root)) throw new HttpError(409, '该项目的 Python 依赖正在更新，请稍后重试');
  changes.add(ctx.root);
  try {
    options.signal?.throwIfAborted();
    await options.beforeInstall?.();
    return await changeTree(ctx, options, temp => wheels(ctx, temp, action, names, options.signal));
  } finally { changes.delete(ctx.root); }
}

const packageName = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/i;
export async function installPythonPackages(projectId, names, options = {}) {
  if (!Array.isArray(names) || names.length < 1 || names.length > 20 || !names.every(value => {
    if (typeof value !== 'string') return false;
    const [name, version, ...extra] = value.split('==');
    return packageName.test(name) && !extra.length &&
      (version === undefined || /^[a-z0-9][a-z0-9._+!-]{0,79}$/i.test(version));
  })) throw new HttpError(400, '请提供 1–20 个 PyPI 包名或 包名==版本，不接受命令、路径或网址');
  return change(projectId, [...new Set(names)], 'install', options);
}

export async function removePythonPackage(projectId, name, options = {}) {
  if (typeof name !== 'string' || !packageName.test(name)) throw new HttpError(400, 'Python 包名无效');
  return change(projectId, [name], 'remove', options);
}
