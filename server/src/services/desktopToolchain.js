import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { hash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { DATA_DIR, DESKTOP as desktop } from '../config.js';
import { HttpError } from '../util.js';
import { checkedDirectory, extraTree, managedBin, texKey } from './desktopTexCatalog.js';

export { desktop };
export const texEngines = ['pdflatex', 'xelatex', 'lualatex'];
const texTools = [...texEngines, 'bibtex', 'synctex', 'kpsewhich', 'fc-list'];
const pdfTools = ['pdftoppm', 'pdfinfo'];
const hasExe = (dir, name) => !!dir && !!fs.statSync(path.join(dir, name + '.exe'), { throwIfNoEntry: false })?.isFile();

// A portable installation may move between launches. Only the launcher
// and the checked application catalog choose executable roots. Never search
// the project directory, the user's PATH or Windows Store app aliases.
function absoluteDirectory(value) {
  return value && path.isAbsolute(value) && !/[;\0\r\n]/.test(value)
    && (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(value)) ? path.normalize(value) : '';
}

export const toolsRoot = path.join(DATA_DIR, 'runtime', 'tools');
function optionalTool(name, dir, command) {
  const root = path.join(toolsRoot, name);
  const bin = path.join(root, dir);
  if (!desktop || !hasExe(bin, command)) return '';
  checkedDirectory(root);
  return checkedDirectory(bin);
}
export function desktopPaths() {
  const root = absoluteDirectory(process.env.CORELATEX_RUNTIME_DIR);
  const find = (candidates, names) => root && candidates.map(dir => path.join(root, dir))
    .find(dir => names.some(name => hasExe(dir, name))) || '';
  const tex = desktop && managedBin('system') || find(['tex/bin/windows', 'tex/bin', 'tex'], texEngines);
  return {
    tex,
    poppler: optionalTool('poppler', 'Library/bin', 'pdfinfo') || find(['poppler/Library/bin', 'poppler/bin', 'poppler'], pdfTools),
    python: optionalTool('python', '', 'python') || find(['python'], ['python']),
  };
}

export function desktopCapabilities({ tex, poppler, python } = desktopPaths()) {
  return {
    engines: texEngines.filter(engine => hasExe(tex, engine)),
    bibtex: hasExe(tex, 'bibtex'),
    synctex: hasExe(tex, 'synctex'),
    python: hasExe(python, 'python'),
    poppler: pdfTools.every(name => hasExe(poppler, name)),
  };
}

export function desktopExecutable(command) {
  const name = path.basename(command).replace(/\.exe$/i, '');
  const paths = desktopPaths();
  const requested = path.isAbsolute(command) && texTools.includes(name) ? path.dirname(command) : '';
  const key = texKey(requested);
  const dir = key !== 'system' ? managedBin(key) : texTools.includes(name) ? paths.tex : pdfTools.includes(name) ? paths.poppler
    : name === 'python' ? paths.python : '';
  if (requested && (!dir || path.relative(requested, dir))) throw new HttpError(409, '所选 TeX 版本未安装。');
  if (!hasExe(dir, name)) {
    const tool = name === 'python' ? 'Python' : pdfTools.includes(name) ? 'Poppler' : 'TeX Live';
    const error = new HttpError(503, '请先在设置的「运行环境」中下载 ' + tool + '。');
    error.code = 'ENOENT';
    throw error;
  }
  return path.join(dir, name + '.exe');
}

export function isolationBroker() {
  const root = absoluteDirectory(process.env.CORELATEX_RUNTIME_DIR);
  return root && process.platform === 'win32' && hasExe(root, 'CoreLatex.Isolate')
    ? path.join(root, 'CoreLatex.Isolate.exe') : '';
}

function under(root, value) {
  const rel = path.relative(root, value);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Give the broker explicit app-owned directories. Never derive ACL roots
// from arbitrary command options, the working directory of Node or PATH.
function sandboxDirectory(value) {
  if (!value) return '-';
  const dir = path.resolve(value);
  const temp = path.relative(os.tmpdir(), dir);
  const projects = path.relative(path.join(DATA_DIR, 'projects'), dir);
  if ((!/^\d+(?:[\\/]|$)/.test(projects) && !/^corelatex-(figure|pdf)-preview-[\w-]+$/.test(temp))
      || path.relative(dir, fs.realpathSync.native(dir))) throw new Error('拒绝授权隔离区外的目录');
  return dir;
}

export function desktopLaunch(command, args, { cwd, env, pythonHome, pythonProjectId, sourceDir, outputDir }) {
  const broker = isolationBroker();
  if (!broker) throw new Error('缺少 Windows 隔离组件，已停止任务。请修复安装。');
  const exe = desktopExecutable(command);
  const name = path.basename(exe, '.exe');
  const tool = name === 'python' ? 'python' : pdfTools.includes(name) ? 'poppler' : 'tex';
  if (tool === 'python' && (!pythonHome || !cwd || !under(path.join(DATA_DIR, 'runtime', 'scripts'), pythonHome)
      || !under(path.join(pythonHome, 'work'), cwd))) throw new Error('缺少独立脚本工作区');
  const read = sandboxDirectory(sourceDir);
  const write = sandboxDirectory(outputDir);
  if (write !== '-' && tool === 'tex' && (read === '-' || !under(read, write) ||
      !['.build', path.join('.build', 'work')].includes(path.relative(read, write)))) {
    throw new Error('无效的编译输出目录');
  }
  if (tool === 'poppler' && write !== '-' && (write !== read ||
      !/^corelatex-(figure|pdf)-preview-[\w-]+$/.test(path.relative(os.tmpdir(), write))
      && !/^\d+[\\/]\.build[\\/]figures$/.test(path.relative(path.join(DATA_DIR, 'projects'), write)))) {
    throw new Error('无效的 PDF 预览目录');
  }
  // Use the same identity for a project's engine, BibTeX and SyncTeX. An ACL
  // change between reading and querying a sidecar would invalidate its ctime.
  const version = texKey(path.dirname(exe));
  const scope = hash('sha256', JSON.stringify([tool, read, version])).slice(0, 24);
  const home = pythonHome || (tool === 'poppler' && under(os.tmpdir(), read) &&
    /^corelatex-(figure|pdf)-preview-[\w-]+$/.test(path.relative(os.tmpdir(), read))
    ? path.join(read, 'profile') : path.join(DATA_DIR, 'runtime', tool, scope));
  const childEnv = desktopEnvironment(path.dirname(exe), { home, python: !!pythonHome, overrides: env });
  if (tool !== 'tex' && under(toolsRoot, exe)) childEnv.CORELATEX_TOOLS_DIR = toolsRoot;
  if (tool === 'python' && pythonProjectId != null) {
    if (!/^[1-9]\d*$/.test(String(pythonProjectId))) throw new HttpError(400, '脚本项目标识无效。');
    const site = path.join(DATA_DIR, 'runtime', 'python', String(pythonProjectId), 'site-packages');
    if (fs.existsSync(site)) childEnv.CORELATEX_PYTHON_SITE = checkedDirectory(site);
  }
  if (tool === 'tex') {
    // TL 2024 and 2025 luaotfload opens the absolute path of ScriptExtensions.txt.
    // The broker still grants project-scoped read access, with no shell escape.
    const lua2024 = name === 'lualatex' && version === '2024';
    if (lua2024 || (name === 'lualatex' && version === 'system')) childEnv.openin_any = 'r';
    // Some Windows TeX engines decode non-ASCII environment paths using a
    // different code page. Drop the common prefix (including the user's
    // installation folder) when we can express the same tree in ASCII.
    const tree = path.resolve(path.dirname(exe), '../..');
    const relative = path.relative(cwd || home, tree);
    const useRelative = (name !== 'lualatex' || lua2024) && /[^\x00-\x7f]/.test(tree) && relative && !path.isAbsolute(relative)
      && !/[^\x00-\x7f]/.test(relative);
    const tex = (useRelative ? relative : tree).split(path.sep).join('/');
    Object.assign(childEnv, {
      TEXMFROOT: tex, TEXMFCNF: tex + ';' + tex + '/texmf-dist/web2c', TEXMFLOCAL: tex + '/texmf-local',
    });
    const packages = extraTree(version);
    // TL 2024 decodes Unicode environment paths differently for format lookup
    // and for luaotfload. Its cache needs a writable relative path, but its
    // font scanner requires absolute paths to avoid listing project ancestors.
    if (lua2024 && useRelative && cwd && outputDir) {
      childEnv.TEXMFCACHE = path.relative(cwd, outputDir).replaceAll('\\', '/') || '.';
      for (const [key, type] of [['OPENTYPEFONTS', 'opentype'], ['TTFONTS', 'truetype'], ['AFMFONTS', 'afm'], ['T1FONTS', 'type1']]) {
        const dirs = [path.join(tree, 'texmf-dist'), packages]
          .map(base => path.join(base, 'fonts', type)).filter(dir => fs.existsSync(dir));
        childEnv[key] = ['.', ...dirs.map(dir => dir.replaceAll('\\', '/') + '//'), '$SystemRoot/fonts//'].join(';');
      }
    }
    if (fs.existsSync(packages)) {
      checkedDirectory(packages);
      const rel = path.relative(cwd || home, packages);
      childEnv.TEXMFHOME = ((name !== 'lualatex' || lua2024) && rel && !path.isAbsolute(rel) && /^[\x00-\x7f]+$/.test(rel)
        ? rel : packages).replaceAll('\\', '/');
    }
  }
  if (path.relative(home, fs.realpathSync.native(home))) throw new Error('不支持使用链接作为隔离目录');
  return {
    executable: broker, cwd: path.dirname(broker), env: childEnv,
    args: [tool, scope, cwd || home, read, write, exe, ...args],
  };
}

// Granting inherited NTFS permissions updates the change time of every
// freshly copied preview input. Do this before observing file changes. Use
// exactly the same validated directories and identity as the real engine.
export async function prepareDesktopTexAccess(runtime, engine, cwd, outputDir, signal) {
  signal?.throwIfAborted();
  const launch = desktopLaunch(path.join(runtime.binDir, engine), [], {
    cwd, sourceDir: cwd, outputDir, env: runtime.env,
  });
  try {
    await promisify(execFile)(launch.executable, ['--prepare-tex', ...launch.args.slice(1)], {
      cwd: launch.cwd, env: launch.env, windowsHide: true, signal, timeout: 60_000,
    });
  } catch (error) {
    signal?.throwIfAborted();
    throw new HttpError(503, error.stderr?.trim() || '无法为编译预览准备 Windows 隔离目录。');
  }
}

// TeX Live writes .fls in UTF-8, but Windows SyncTeX uses the machine's
// ANSI code page for both its sidecar and the command-line tool's output.
export function decodeSynctex(bytes) {
  if (!desktop || process.platform !== 'win32' || isUtf8(bytes)) return bytes.toString('utf8');
  const page = process.env.CORELATEX_WINDOWS_CODEPAGE || '936';
  const encoding = { 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 65001: 'utf-8' }[page] || 'windows-' + page;
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { return bytes.toString('utf8'); }
}

function desktopFonts(home, windows, texBin) {
  const fonts = texBin && path.resolve(texBin, '../..', 'texmf-dist', 'fonts');
  const dirs = [path.join(windows, 'Fonts'), ...(fonts ? [path.join(fonts, 'opentype'), path.join(fonts, 'truetype')] : [])];
  const cache = path.join(home, 'font-cache');
  fs.mkdirSync(cache, { recursive: true });
  const xml = value => value.replaceAll('\\', '/').replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  const content = '<?xml version="1.0"?><fontconfig>' +
    dirs.map(dir => '<dir>' + xml(dir) + '</dir>').join('') + '<cachedir>' + xml(cache) + '</cachedir></fontconfig>\n';
  const config = path.join(home, 'fonts.conf');
  if (!fs.existsSync(config) || fs.readFileSync(config, 'utf8') !== content) {
    const temp = config + '.' + randomUUID();
    fs.writeFileSync(temp, content);
    fs.renameSync(temp, config);
  }
  return { FONTCONFIG_FILE: config, XE_FONTCONFIG_PATH: home, XE_FC_CACHEDIR: cache };
}

// The install directory can be read-only. Direct all writable user trees to
// application data. Python gets a fresh home for *each* invocation.
export function desktopEnvironment(binDir, { home = path.join(DATA_DIR, 'runtime', 'tex'), python = false, overrides } = {}) {
  const windows = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const tmp = path.join(home, 'tmp');
  const local = path.join(home, 'local');
  const roaming = path.join(home, 'roaming');
  for (const dir of [tmp, local, roaming]) fs.mkdirSync(dir, { recursive: true });
  const env = {
    SystemRoot: windows, WINDIR: windows,
    PATH: [binDir, path.join(windows, 'System32'), windows].filter(Boolean).join(path.delimiter),
    NoDefaultCurrentDirectoryInExePath: '1',
    HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2),
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, TMP: tmp, TEMP: tmp, TMPDIR: tmp,
  };
  if (python) return {
    ...env, PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
    PIP_CONFIG_FILE: 'nul', PIP_NO_INDEX: '1', MPLCONFIGDIR: path.join(home, 'matplotlib'), MPLBACKEND: 'Agg',
  };
  // Kpathsea accepts forward slashes on Windows. Do not import TEXINPUTS,
  // TEXMFCNF or fontconfig paths from a different TeX installation.
  const tree = dir => path.join(home, dir).replaceAll('\\', '/');
  fs.mkdirSync(path.join(home, 'texmf-var'), { recursive: true });
  return {
    ...env, ...desktopFonts(home, windows, binDir || desktopPaths().tex),
    TEXMFHOME: tree('texmf'), TEXMFVAR: tree('texmf-var'), TEXMFCACHE: tree('texmf-var'), TEXMFCONFIG: tree('texmf-config'),
    openin_any: 'p', openout_any: 'p', shell_escape: 'f',
    SYNCTEX_VIEWER: '', SYNCTEX_EDITOR: '', LC_ALL: 'C',
    ...(overrides?.BIBINPUTS && { BIBINPUTS: overrides.BIBINPUTS }),
    ...(overrides?.BSTINPUTS && { BSTINPUTS: overrides.BSTINPUTS }),
  };
}

export function scriptsAllowed(config) {
  return desktop ? config?.allowRunScripts === true : config?.allowRunScripts !== false;
}
