import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export function commands(nodes, choice) {
  const preflight = [process.execPath, 'scripts/run-preflight.mjs'];
  const m0 = [process.execPath, 'scripts/run-m0-conformance.mjs'];
  if (choice === 'all') return [preflight, m0];
  if (choice === 'preflight') return [preflight];
  if (choice === 'm0') return [m0];
  if (nodes.has(choice)) return [['cargo', 'test', '--locked', '-p', choice]];
  throw new Error('expected preflight, m0, all or a registered package');
}

function run(command, root, env, verbose) {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), {
      cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const hash = createHash('sha256');
    let tail = Buffer.alloc(0);
    let bytes = 0;
    function take(chunk) {
      hash.update(chunk);
      bytes += chunk.length;
      tail = Buffer.concat([tail, chunk]).subarray(-4096);
      if (verbose) process.stderr.write(chunk);
    }
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const exit = code ?? 1;
      const record = { command: command.slice(command[0] === process.execPath ? 1 : 0),
        exit, signal, bytes, logSHA256: hash.digest('hex') };
      if (exit && !verbose) record.tail = tail.toString('utf8');
      resolve(record);
    });
  });
}

export async function check(project, choice, verbose, execute = run) {
  const steps = commands(project.nodes, choice);
  const parent = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(parent, 'zryna-'));
  const identity = lstatSync(scratch, { bigint: true });
  const target = join(scratch, 'target');
  const env = { ...process.env, CARGO_TARGET_DIR: target, CARGO_BUILD_BUILD_DIR: target,
    CARGO_BUILD_TARGET_DIR: target,
    TMPDIR: scratch, TMP: scratch, TEMP: scratch };
  const results = [];
  let interrupted = 0;
  // Let an active process settle before cleanup. Do not start the next phase.
  const interrupt = () => { interrupted = 130; };
  const terminate = () => { interrupted = 143; };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    // The Linux driver binds a filesystem socket below its temporary installation.
    // Reserve seven PID digits and two fixture-counter digits within sun_path.
    if (process.platform === 'linux' && project.nodes.has('zryna-driver')
        && ['all', 'preflight', 'm0', 'zryna-driver'].includes(choice)) {
      const socket = join(scratch, 'zryna-installation-files-4194304-99', 'installation/provider/worker.mjs');
      if (Buffer.byteLength(socket) > 107) {
        throw new Error('Linux driver socket path too long. Set a shorter TMPDIR such as /tmp and retry.');
      }
    }
    for (const step of steps) {
      const result = await execute(step, project.root, env, verbose);
      results.push(result);
      if (interrupted || result.exit !== 0) break;
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    const current = lstatSync(scratch, { bigint: true });
    if (!current.isDirectory() || !identity.isDirectory() || identity.dev !== current.dev
        || identity.ino !== current.ino || realpathSync(scratch) !== scratch) {
      throw new Error('temporary build directory changed, cleanup refused');
    }
    rmSync(scratch, { recursive: true, maxRetries: 3 });
  }
  return { checks: results, cleaned: true, exit: interrupted || results.at(-1).exit };
}
