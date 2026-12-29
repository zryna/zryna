import { execFileSync, spawn } from 'node:child_process';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const WINDOWS = process.platform === 'win32';

// The replay observes the existing 30s native check and 30s cargo metadata limits.
// The driver reserves 5s plus 5s cleanup for each Node probe and invocation.
// Budget 15s of harness allowance for checkout scans, publication and event delivery.
export const stages = Object.freeze({
  nativeCheck: 30_000,
  metadata: 30_000,
  nodeProbe: 5_000,
  nodeRun: 5_000,
  cleanup: 5_000,
  localIo: 15_000,
});
const windowsLaunch = stages.metadata + stages.nodeProbe + stages.nodeRun
  + 2 * stages.cleanup + stages.localIo;
export const hardStopMs = 10_000;
export const comparisonWaitMs = 2 * stages.nativeCheck
  + 2 * (stages.metadata + stages.localIo) + 2 * windowsLaunch;

export function eventBudget(name, windows = WINDOWS) {
  if (!windows) return 45_000;
  if (name === 'restart-stopped') return windowsLaunch;
  if (name === 'restarted' || name === 'restart-failed' || name === 'cancelled') {
    return stages.nativeCheck + windowsLaunch;
  }
  return 45_000;
}

export async function replaceSaved(from, to, { windows = WINDOWS, rename = renameSync, wait = delay } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (!windows || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt === 24) throw error;
      await wait(Math.min(160, 40 * 2 ** attempt));
    }
  }
}

export async function observeWithin(promise, milliseconds) {
  const cancel = new AbortController();
  try {
    return await Promise.race([promise, delay(milliseconds, undefined, { signal: cancel.signal })]);
  } finally {
    cancel.abort();
  }
}

export function replayChild(executable, args, cwd) {
  const child = spawn(executable, args, {
    cwd, windowsHide: true, detached: !WINDOWS, stdio: ['pipe', 'pipe', 'pipe'],
  });
  // A watchdog can race a previously delivered process exit while closing stdin.
  child.stdin.on('error', () => {});
  let ended;
  const closed = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status, signal) => {
      ended = { status, signal };
      resolve(ended);
    });
  });

  async function terminate() {
    child.stdin.end();
    if (!ended && child.pid && child.exitCode === null && child.signalCode === null) {
      if (WINDOWS) {
        try {
          execFileSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
            ['/PID', String(child.pid), '/T', '/F'], { timeout: hardStopMs, windowsHide: true, stdio: 'ignore' });
        } catch (error) {
          if (!await observeWithin(closed, 1000)) throw error;
        }
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
    const result = ended ?? await observeWithin(closed, hardStopMs);
    if (!result) {
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      throw new Error('replay watchdog could not confirm process reaping');
    }
    return result;
  }

  async function stop(grace = eventBudget('cancelled')) {
    if (ended) return { ...ended, forced: false };
    child.stdin.end('stop\n');
    const graceful = await observeWithin(closed, grace);
    if (graceful) return { ...graceful, forced: false };
    return { ...await terminate(), forced: true };
  }

  return { child, closed, stop, terminate, outcome: () => ended };
}
