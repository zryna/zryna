import { spawn } from 'node:child_process';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';

const closeWaitMs = 1000;

function confirmsCompilerResult(status, stdout) {
  try {
    const result = JSON.parse(stdout);
    return status !== null && status >= 0 && status <= 5 && result.version === 1 && result.command === 'build'
      && result.ok === (status === 0) && Array.isArray(result.diagnostics);
  } catch {
    return false;
  }
}

export function runTrialChild(command, args, {
  cwd, env, timeout, input, maxBuffer = 1024 * 1024, compiler = false,
}) {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + timeout;
    const linux = process.platform === 'linux';
    const child = spawn(command, args, {
      cwd, env, shell: false, windowsHide: true, detached: linux,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const output = { stdout: [], stderr: [] };
    const lengths = { stdout: 0, stderr: 0 };
    let error;
    let stopping = false;
    let done = false;
    let closeTimer;

    function finish(status, signal) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      child.stdin?.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      const stdout = Buffer.concat(output.stdout).toString('utf8');
      const framed = !compiler || confirmsCompilerResult(status, stdout);
      if (!error && status === 0 && !signal && framed) {
        resolve(stdout);
        return;
      }
      const cleanupUnconfirmed = stopping || Boolean(signal)
        || Boolean(child.pid && (status === null || !framed));
      reject(Object.assign(new Error('trial child failed'), {
        code: error ?? status, stdout, stderrBytes: lengths.stderr, cleanupUnconfirmed,
      }));
    }

    function stop(reason) {
      error ??= reason;
      if (stopping) return;
      stopping = true;
      closeTimer = setTimeout(() => finish(null, null), closeWaitMs);
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (linux) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Failure to terminate cannot authorize retirement of the private checkout.
      }
    }

    const timer = setTimeout(() => stop('ETIMEDOUT'), timeout);
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', chunk => {
        if (done || stopping) return;
        lengths[name] += chunk.length;
        if (lengths[name] > maxBuffer) stop('MAXOUTPUT');
        else output[name].push(chunk);
      });
    }
    child.on('error', cause => {
      error ??= cause.code ?? 'SPAWN';
      if (child.pid) stop(error);
    });
    child.once('close', (status, signal) => {
      if (!error && performance.now() >= deadline) stop('ETIMEDOUT');
      finish(status, signal);
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // Early exit is reported by the child close handler.
      child.stdin.end(input);
    }
  });
}

export function retireTrial(parent, scratch, owner) {
  try {
    const current = lstatSync(scratch, { bigint: true });
    if (parent !== realpathSync(tmpdir()) || !/^zryna-local-proposal-[A-Za-z0-9]{6}$/.test(basename(scratch))
      || dirname(scratch) !== parent || realpathSync(scratch) !== scratch || !current.isDirectory()
      || current.dev !== owner.dev || current.ino !== owner.ino) return 'identity-changed';
    rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 100 });
    return 'removed';
  } catch {
    return 'unconfirmed';
  }
}
