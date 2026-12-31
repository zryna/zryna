import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { performance } from 'node:perf_hooks';

// The child reports a fixed phase without forwarding tool output from the build environment.
export const replicaExit = Object.freeze({
  'Git source': 70, 'output directory': 71, 'Cargo launch': 72, 'Cargo build': 73,
});

const parallelMemoryBytes = 12 * 1024 ** 3;

function runnerCapacity() {
  return {
    availableCpus: availableParallelism(),
    availableMemoryBytes: Math.min(freemem(), process.availableMemory()),
  };
}

function replicaScheduling(mode, capacity) {
  if (mode !== 'serial' && mode !== 'auto') {
    throw new Error('Expected serial or auto portable replica mode.');
  }
  const { availableCpus, availableMemoryBytes } = capacity();
  const parallel = mode === 'auto' && availableCpus >= 4 && availableMemoryBytes >= parallelMemoryBytes;
  return { mode: parallel ? 'parallel' : 'serial', availableCpus, availableMemoryBytes };
}

function contains(parent, child) {
  const offset = relative(parent, child);
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep);
}

function directory(path) {
  const canonical = realpathSync(path);
  if (!statSync(canonical).isDirectory()) throw new Error('Replica roots must be directories.');
  return canonical;
}

function replicaBuild(cwd, output, number) {
  const build = join(output, 'build-' + number);
  const script = join(cwd, 'scripts', 'portable-setup', 'build-server.mjs');
  if (lstatSync(build, { throwIfNoEntry: false })) throw new Error('Replica build directory already exists.');
  if (!lstatSync(script, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Replica checkout is missing its regular server build script.');
  }
  const windows = process.platform === 'win32';
  const target = windows ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu';
  const executable = windows ? 'zryna-language-server.exe' : 'zryna-language-server';
  return { number, cwd, build, script, binary: join(build, 'target', target, 'release', executable) };
}

async function compile(replica, spawnProcess) {
  const started = performance.now();
  await new Promise((resolve, reject) => {
    const child = spawnProcess(process.execPath, [
      replica.script, '--source', replica.cwd, '--output', replica.build,
    ], { cwd: replica.cwd, shell: false, windowsHide: true, stdio: 'ignore' });
    let spawnFailed = false;
    child.once('error', () => { spawnFailed = true; });
    // The close event follows exit, or a failed spawn. Drain the child before reporting a result.
    child.once('close', (code, signal) => {
      if (spawnFailed || code !== 0 || signal) {
        const phase = Object.keys(replicaExit).find(name => replicaExit[name] === code);
        const status = 'exit status ' + code;
        const failure = spawnFailed ? 'spawn error' : signal ?? (phase ? phase + ', ' + status : status);
        reject(new Error('Server replica ' + replica.number + ' failed (' + failure + ').'));
      } else {
        resolve();
      }
    });
  });
  return performance.now() - started;
}

function binaryDigest(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.size === 0) throw new Error('Replica server binary is missing or empty.');
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export async function buildServerReplicas({ source, replicaSource, output, mode = 'serial' },
  { spawnProcess = spawn, capacity = runnerCapacity, onSchedule } = {}) {
  const scheduling = replicaScheduling(mode, capacity);
  const first = directory(source);
  const second = directory(replicaSource);
  const work = directory(output);
  if (contains(first, second) || contains(second, first)) {
    throw new Error('Replica source directories must be distinct and independent.');
  }
  if (contains(first, work) || contains(second, work)) {
    throw new Error('External replica build directory required.');
  }
  const replicas = [replicaBuild(first, work, 1), replicaBuild(second, work, 2)];
  onSchedule?.(scheduling.mode);
  const started = performance.now();
  let replicaMilliseconds;
  if (scheduling.mode === 'parallel') {
    const results = await Promise.allSettled(replicas.map(replica => compile(replica, spawnProcess)));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
    replicaMilliseconds = results.map(result => result.value);
  } else {
    replicaMilliseconds = [];
    for (const replica of replicas) replicaMilliseconds.push(await compile(replica, spawnProcess));
  }
  const timing = {
    ...scheduling, totalMilliseconds: performance.now() - started, replicaMilliseconds,
  };
  const binaries = replicas.map(replica => replica.binary);
  const serverReplicas = binaries.map(binaryDigest);
  if (serverReplicas[0] !== serverReplicas[1]) throw new Error('Server replicas differ.');
  writeFileSync(join(work, 'replica-timing.json'), JSON.stringify(timing, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
  return { binaries, serverReplicas, timing };
}