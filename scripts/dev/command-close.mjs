import { performance } from 'node:perf_hooks';

const closeGraceMs = 5_000;

// Wait for both the execFile reply and the direct child's close event.
export async function waitForCommand(pending, deadline) {
  const child = pending.child;
  const closed = new Promise(resolve => child.once('close', () => resolve(performance.now())));
  const output = pending.then(value => ({ value }), error => ({ error }));
  let watchdog;
  const overrun = new Promise(resolve => {
    watchdog = setTimeout(() => resolve(null), Math.max(0, Math.ceil(deadline + closeGraceMs - performance.now())));
  });
  try {
    const result = await Promise.race([Promise.all([closed, output]), overrun]);
    if (result) return result;
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* Cleanup remains unconfirmed. */ }
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    return null;
  } finally {
    clearTimeout(watchdog);
  }
}
