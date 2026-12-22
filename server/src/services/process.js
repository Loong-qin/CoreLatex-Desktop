import { spawn } from 'node:child_process';
import { desktop, desktopLaunch } from './desktopToolchain.js';
import { runtimeEnvironment, runtimeGuardStreams } from './runtimeEnvironment.js';

// Output is bounded while it is read; cancellation terminates the owned process group.
export function runProcess(command, args = [], {
  cwd, env, signal, timeoutMs = 60000, maxOutputBytes = 1024 * 1024, pythonHome, pythonProjectId, sourceDir, outputDir, decode = bytes => bytes.toString('utf8'),
} = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const launch = desktop ? desktopLaunch(command, args, { cwd, env, pythonHome, pythonProjectId, sourceDir, outputDir })
      : { executable: command, args, cwd, env: runtimeEnvironment(env || process.env) };
    const child = spawn(launch.executable, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true, detached: grouped,
      stdio: desktop ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', ...runtimeGuardStreams()] });
    let forceStop;
    if (desktop) child.stdin.on('error', () => {}); // broker may already have exited
    const chunks = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    let outputTruncated = false, timedOut = false, aborted = false;
    let stopping = false;
    const kill = () => {
      if (stopping) return;
      stopping = true;
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else if (desktop && child.pid && child.exitCode === null) {
          child.stdin.end('stop');
          forceStop = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 3000);
        }
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') try { child.kill('SIGKILL'); } catch {}
      }
    };
    const abort = () => { aborted = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(forceStop);
      signal?.removeEventListener('abort', abort);
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', (value) => {
        const remaining = Math.max(0, maxOutputBytes - sizes[stream]);
        if (value.length > remaining) outputTruncated = true;
        if (remaining) {
          const kept = value.subarray(0, remaining);
          chunks[stream].push(kept);
          sizes[stream] += kept.length;
        }
      });
    }
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code, exitSignal) => {
      cleanup();
      // Do not leave background descendants running after their tool has returned.
      if (grouped) kill();
      if (aborted || signal?.aborted) {
        reject(signal?.reason || new DOMException('Operation cancelled', 'AbortError'));
        return;
      }
      resolve({
        stdout: decode(Buffer.concat(chunks.stdout)),
        stderr: decode(Buffer.concat(chunks.stderr)),
        exitCode: timedOut ? 124 : (code ?? 1),
        exitSignal, timedOut, outputTruncated,
      });
    });
  });
}
