import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { workspaceRoot, digest, loadAndValidateM3Conformance } from '../check-m3-conformance.mjs';

function command(id, executable, args, timeout = 10 * 60_000) {
  return Object.freeze({ id, executable, args: Object.freeze(args), timeout });
}
const cargo = (id, args) => command(id, 'cargo', ['test', '--locked', ...args]);
export const QUICK = Object.freeze([
  command('registry-self-tests', 'node', ['--test', 'tests/m3-conformance.test.mjs', 'tests/m3-public-docs.test.mjs']),
  command('v4-source-contract', 'node', ['--test', 'tests/syntax-protocol-v4.test.mjs', 'adapters/typescript-6/test/worker-v4.test.mjs']),
  cargo('candidate-fixed-oracles', ['-p', 'zryna-driver', '--lib', 'ownership_commands::conformance::']),
  cargo('public-profile-corpus', ['-p', 'zryna', '--test', 'm3_public']),
]);
export const FULL = Object.freeze([
  ...QUICK,
  cargo('layout-boundaries', ['-p', 'zryna-layout', '--', '--include-ignored']),
  cargo('runtime-abi-boundaries', ['-p', 'zryna-ownership-runtime-abi', '--', '--include-ignored']),
  cargo('ownership-ir-boundaries', ['-p', 'zryna-ir', 'data_ownership_v1', '--', '--include-ignored']),
  cargo('ownership-source-boundaries', ['-p', 'zryna-semantics', 'data_ownership_v1', '--', '--include-ignored']),
  cargo('targets-and-native-mir', ['-p', 'zryna-backend-javascript', '-p', 'zryna-backend-webassembly', '-p', 'zryna-backend-native', '-p', 'zryna-native-mir', '--', '--include-ignored']),
  cargo('candidate-security-runtime-and-transactions', ['-p', 'zryna-driver', 'ownership_', '--', '--include-ignored']),
]);
const quickDigest = 'da1fd773a800a162fba3b3d275d8290d37c76643d4e6cb468b49936210348634';
const fullDigest = '8586548e11c9c588e9dd1fe314c9913b475943cf82d1938ff1a5a353279f2aaa';
const pairedCommands = Object.freeze(QUICK.slice(2, 4));

export function splitM3Commands(commands) {
  const start = commands.indexOf(pairedCommands[0]);
  if (start < 0 || commands[start + 1] !== pairedCommands[1]) {
    throw new Error('M3 paired commands must be adjacent');
  }
  return [commands.slice(0, start), commands.slice(start + pairedCommands.length)];
}

export function validateCommands(commands, full = false) {
  if (digest(JSON.stringify(commands)) !== (full ? fullDigest : quickDigest)) {
    throw new Error('M3 command authority differs from the frozen inventory');
  }
  return commands;
}
function spawnCommand(entry, spawn = spawnSync) {
  return spawn(entry.executable, entry.args, {
    cwd: workspaceRoot, env: process.env, shell: false, windowsHide: true,
    encoding: 'utf8', timeout: entry.timeout, maxBuffer: 16 * 1024 * 1024,
  });
}

function writeCommandOutput(result) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
}

function reportCommandResult(entry, result) {
  writeCommandOutput(result);
  if (result.error || result.status !== 0 || result.signal) {
    throw new Error(`${entry.id} failed: ${result.error?.message ?? result.signal ?? result.status}`);
  }
  const output = result.stdout ?? '';
  if (entry.executable === 'cargo' && !/test result: ok\. [1-9][0-9]* passed;/.test(output)) {
    throw new Error(`${entry.id} executed no passing tests`);
  }
}
export function runCommand(entry, spawn = spawnSync) {
  console.log(`[m3] ${entry.id}`);
  reportCommandResult(entry, spawnCommand(entry, spawn));
}

export function canPairM3Commands(host, arch, cores, testThreads, freeBytes) {
  return (host === 'linux' || host === 'win32') && arch === 'x64'
    && Number.isSafeInteger(cores) && cores >= 8 && testThreads === '2'
    && Number.isSafeInteger(freeBytes) && freeBytes >= 8 * 1024 ** 3;
}

function canShareCheckout(host, arch) {
  if (host !== process.platform || arch !== process.arch) return false;
  try {
    const freeBytes = process.availableMemory();
    if (!canPairM3Commands(host, arch, availableParallelism(), process.env.RUST_TEST_THREADS, freeBytes)) {
      return false;
    }
    return m3ScratchRootsSafe(host, process.env);
  } catch {
    return false;
  }
}

export function m3ScratchRootsSafe(host, env) {
  try {
    const root = realpathSync(workspaceRoot);
    // Require explicit Windows paths. The native and Node fallback locations can differ.
    const scratchRoots = host === 'win32' ? [env.TMP, env.TEMP] : [env.TMPDIR ?? '/tmp'];
    if (host === 'win32' && env.SystemTemp !== undefined) scratchRoots.push(env.SystemTemp);
    // Driver fixtures must stay outside the checkout paths observed by the public corpus.
    return scratchRoots.every(directory => {
      if (!directory || !isAbsolute(directory) || !statSync(directory).isDirectory()) return false;
      const offset = relative(root, realpathSync(directory));
      return isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`);
    });
  } catch {
    return false;
  }
}

function startM3Worker(id) {
  return new Worker(new URL(import.meta.url), { workerData: { m3PairCommand: id } });
}

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

function validWorkerResult(result) {
  if (!hasKeys(result, ['status', 'signal', 'error', 'stdout', 'stderr'])) return false;
  return (result.status === null || Number.isSafeInteger(result.status))
    && (result.signal === null || typeof result.signal === 'string' && result.signal.length > 0)
    && (result.error === null || hasKeys(result.error, ['code', 'message'])
      && (result.error.code === null || typeof result.error.code === 'string')
      && typeof result.error.message === 'string' && result.error.message.length > 0)
    && typeof result.stdout === 'string' && typeof result.stderr === 'string';
}

function observeM3Worker(entry, startWorker) {
  return new Promise(resolve => {
    const worker = startWorker(entry.id);
    let result;
    let replies = 0;
    let failure;
    worker.on('message', message => {
      replies += 1;
      if (replies === 1) result = message;
    });
    const recordError = error => { failure ??= error instanceof Error ? error.message : String(error); };
    worker.on('error', recordError);
    worker.on('messageerror', recordError);
    worker.once('exit', status => {
      const reply = replies === 1 && validWorkerResult(result) ? result : null;
      if (status !== 0) failure ??= `worker exited with code ${status}`;
      if (replies !== 1) failure ??= `expected one worker reply, received ${replies}`;
      if (!reply) failure ??= 'invalid worker reply';
      resolve({ reply, failure });
    });
  });
}

export async function runM3Pair(startWorker = startM3Worker) {
  const results = await Promise.allSettled(pairedCommands.map(entry => observeM3Worker(entry, startWorker)));
  const failures = [];
  // Write both transcripts in registry order after both workers exit.
  for (const [index, entry] of pairedCommands.entries()) {
    const outcome = results[index];
    console.log(`[m3] ${entry.id}`);
    try {
      if (outcome.status === 'rejected') {
        const error = outcome.reason;
        throw new Error(`${entry.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const { reply, failure } = outcome.value;
      if (failure !== undefined) {
        if (reply) writeCommandOutput(reply);
        throw new Error(`${entry.id} failed: ${failure}`);
      }
      reportCommandResult(entry, reply);
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

if (!isMainThread && workerData && Object.hasOwn(workerData, 'm3PairCommand')) {
  validateCommands(QUICK);
  const entry = pairedCommands.find(command => command.id === workerData.m3PairCommand);
  if (!entry) throw new Error('invalid M3 pair command');
  const { status, signal, error, stdout, stderr } = spawnCommand(entry);
  parentPort.postMessage({
    status, signal, error: error ? { code: error.code ?? null, message: error.message } : null,
    stdout: stdout ?? '', stderr: stderr ?? '',
  });
}

export async function runM3(full = false, spawn = spawnSync, host = process.platform, arch = process.arch) {
  if (!['linux', 'win32'].includes(host) || arch !== 'x64') throw new Error('unsupported M3 gate host');
  const registry = loadAndValidateM3Conformance();
  const commands = validateCommands(full ? FULL : QUICK, full);
  if (spawn === spawnSync && canShareCheckout(host, arch)) {
    const [before, after] = splitM3Commands(commands);
    for (const entry of before) runCommand(entry, spawn);
    await runM3Pair();
    for (const entry of after) runCommand(entry, spawn);
  } else {
    for (const entry of commands) runCommand(entry, spawn);
  }
  if (full) for (const evidence of registry.evidence) {
    if (evidence.host === 'linux-x86_64' && host !== 'linux') {
      console.log(`[m3] ${evidence.id}: unsupported on Windows; Linux evidence required by aggregate`);
      continue;
    }
    runCommand(cargo(evidence.id, ['-p', evidence.package, '--lib', evidence.test, '--', '--exact', '--include-ignored']), spawn);
  }
  console.log(`M3 ${full ? 'full' : 'quick'} gate passed on ${host}/${arch}.`);
}
