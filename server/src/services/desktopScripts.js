import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from '../config.js';
import { pythonProjectKey } from './desktopPythonPackages.js';
import { scriptDirectory, snapshotScriptWorkspace, validScriptName } from './desktopScriptWorkspace.js';
import { runProcess } from './process.js';

const runner = fileURLToPath(new URL('./desktopScriptRunner.py', import.meta.url));
const usage = '桌面版仅支持内置 Python。请使用 python 脚本.py [参数] 或 python -c "代码"，不能使用 shell 命令。';

// This is argument splitting, not a shell. No expansions, pipes, redirection
// or command substitution. Preserve Windows path separators and empty args.
export function splitScriptArgs(text) {
  if (text.includes('\0') || !text.isWellFormed()) throw new Error('脚本参数无效');
  const args = [];
  let quote = '', part = '', started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && text[i + 1] === '"') part += text[++i];
      else part += c;
    } else if (c === '"' || c === "'") { quote = c; started = true; }
    else if (/[;&|<>\r\n]/.test(c)) throw new Error(usage);
    else if (/\s/.test(c)) {
      if (started) args.push(part);
      started = false;
      part = '';
    } else { part += c; started = true; }
  }
  if (quote) throw new Error('脚本参数中的引号未闭合');
  if (started) args.push(part);
  return args;
}

function scriptPath(filename) {
  if (!filename || !/\.py$/i.test(filename) || /^[/\\]/.test(filename)) throw new Error(usage);
  const parts = filename.split(/[/\\]/).filter(part => part && part !== '.');
  if (!parts.every(validScriptName)) throw new Error(usage);
  return path.join(...parts);
}

function mapArgument(arg, root, work) {
  const prefix = arg.match(/^--?[^=]+=/)?.[0] || '';
  const value = arg.slice(prefix.length);
  if (!path.isAbsolute(value)) return arg;
  const rel = path.relative(root, value);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return arg;
  return prefix + path.join(work, rel);
}

export async function runDesktopPython({ command, skill, root, projectId, signal, timeoutMs = 60_000 }) {
  signal?.throwIfAborted();
  // Only the trusted project context selects a package tree. A standalone
  // invocation with no project continues to see just the bundled libraries.
  const pythonProjectId = projectId == null ? undefined : pythonProjectKey(projectId);
  const args = splitScriptArgs(command.trim());
  const isSkill = skill != null;
  if (isSkill) {
    args.unshift(scriptPath(skill));
  } else {
    if (!/^python3?(?:\.exe)?$/i.test(args.shift() || '')) throw new Error(usage);
    if (args[0] === '-c') {
      if (!args[1]?.trim()) throw new Error(usage);
    } else {
      args[0] = scriptPath(args[0]?.replace(/^_workspace[/\\]/, ''));
    }
  }
  const dir = path.join(DATA_DIR, 'runtime', 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  scriptDirectory(dir);
  const home = fs.mkdtempSync(path.join(dir, 'job-'));
  try {
    const work = path.join(home, 'work');
    const publish = await snapshotScriptWorkspace(root, work, signal);
    const localRunner = path.join(home, path.basename(runner));
    fs.copyFileSync(runner, localRunner, fs.constants.COPYFILE_EXCL);
    if (args[0] !== '-c') {
      const target = path.join(work, args[0]);
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) throw new Error('脚本不存在：' + args[0]);
      args[0] = target;
    }
    for (let i = args[0] === '-c' ? 2 : 1; i < args.length; i++) args[i] = mapArgument(args[i], root, work);
    const cwd = isSkill ? path.dirname(args[0]) : work;
    const result = await runProcess('python', ['-I', '-S', '-B', '-X', 'utf8', localRunner, ...args], {
      cwd, signal, timeoutMs, maxOutputBytes: 20_000, pythonHome: home, pythonProjectId,
    });
    signal?.throwIfAborted();
    // Skills return their output on stdout/stderr. Their installed source
    // and resources must remain unchanged even on a successful run.
    if (!isSkill && result.exitCode === 0 && !result.timedOut && !result.exitSignal) await publish();
    return result;
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}
