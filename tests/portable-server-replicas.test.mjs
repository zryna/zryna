import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { buildServerReplicas } from '../scripts/portable-setup/server-replicas.mjs';

const gib = 1024 ** 3;
const capacity = (availableCpus = 4, availableMemoryBytes = 12 * gib) =>
  () => ({ availableCpus, availableMemoryBytes });

test('portable setup opts only the Windows replica step into capacity checks', () => {
  const workflow = new URL('../.github/workflows/portable-setup.yml', import.meta.url);
  const { build, accept } = parse(readFileSync(workflow, 'utf8')).jobs;
  const steps = build.steps.filter(step => step.env?.ZRYNA_PORTABLE_REPLICA_MODE !== undefined);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].run, 'node scripts/portable-setup/ci.mjs "${{ runner.temp }}/portable-evidence"');
  assert.equal(steps[0].env.GH_TOKEN, '${{ github.token }}');
  assert.equal(steps[0].env.ZRYNA_PORTABLE_REPLICA_MODE,
    "${{ matrix.os == 'windows-2022' && 'auto' || 'serial' }}");
  const rust = build.steps.find(step => step.uses?.startsWith('dtolnay/rust-toolchain@'));
  assert.equal(rust.with.components, 'rustfmt, clippy');
  const fetch = build.steps.find(step => step.run === 'cargo fetch --locked --target x86_64-pc-windows-msvc');
  assert.equal(fetch.if, "matrix.os == 'windows-2022'");
  assert(build.steps.indexOf(rust) < build.steps.indexOf(fetch));
  assert(build.steps.indexOf(fetch) < build.steps.indexOf(steps[0]));
  assert.equal(steps[0].env.CARGO_NET_OFFLINE,
    "${{ matrix.os == 'windows-2022' && 'true' || 'false' }}");
  assert.equal(accept.needs, 'build');
});

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'portable pair-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'candidate');
  const output = join(root, 'evidence');
  const replicaSource = join(output, 'replica-source');
  for (const cwd of [source, replicaSource]) {
    const script = join(cwd, 'scripts', 'portable-setup', 'build-server.mjs');
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, '');
  }
  return { source, replicaSource, output };
}

function launcher() {
  const calls = [];
  const spawnProcess = (executable, args, options) => {
    const child = new EventEmitter();
    calls.push({ executable, args, options, child });
    return child;
  };
  return { calls, spawnProcess };
}

function binaryPath(build) {
  const windows = process.platform === 'win32';
  return join(build, 'target', windows ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu',
    'release', windows ? 'zryna-language-server.exe' : 'zryna-language-server');
}

function finish(call, bytes = 'same server', code = 0, signal = null) {
  if (bytes !== null) {
    const binary = binaryPath(call.args.at(-1));
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, bytes);
  }
  call.child.emit('close', code, signal);
}

function timingFile(args) {
  return join(args.output, 'replica-timing.json');
}

test('default serial mode and constrained auto complete replica one before starting replica two', async t => {
  for (const [label, mode, limits] of [
    ['default', undefined, capacity()],
    ['explicit serial', 'serial', capacity()],
    ['limited CPUs', 'auto', capacity(3)],
    ['limited memory', 'auto', capacity(4, 12 * gib - 1)],
  ]) {
    await t.test(label, async t => {
      const args = { ...workspace(t), mode };
      const { calls, spawnProcess } = launcher();
      const pending = buildServerReplicas(args, { spawnProcess, capacity: limits });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].options.cwd, args.source);
      finish(calls[0]);
      await setImmediate();
      assert.equal(calls.length, 2);
      assert.equal(calls[1].options.cwd, args.replicaSource);
      assert.equal(existsSync(timingFile(args)), false);
      finish(calls[1]);
      assert.equal((await pending).timing.mode, 'serial');
    });
  }
});

test('eligible auto starts separate build commands and keeps results in replica order', async t => {
  const args = { ...workspace(t), mode: 'auto' };
  const { calls, spawnProcess } = launcher();
  const pending = buildServerReplicas(args, { spawnProcess, capacity: capacity() });
  assert.equal(calls.length, 2);
  for (const [index, cwd] of [args.source, args.replicaSource].entries()) {
    assert.equal(calls[index].executable, process.execPath);
    assert.deepEqual(calls[index].args, [
      join(cwd, 'scripts', 'portable-setup', 'build-server.mjs'),
      '--source', cwd, '--output', join(args.output, 'build-' + (index + 1)),
    ]);
    assert.deepEqual(calls[index].options, { cwd, shell: false, windowsHide: true, stdio: 'ignore' });
  }
  finish(calls[1]);
  await setImmediate();
  assert.equal(existsSync(timingFile(args)), false);
  finish(calls[0]);
  const result = await pending;
  assert.deepEqual(result.binaries, [1, 2].map(number => binaryPath(join(args.output, 'build-' + number))));
  assert.deepEqual(result.serverReplicas, [result.serverReplicas[0], result.serverReplicas[0]]);
  assert.match(result.serverReplicas[0], /^[0-9a-f]{64}$/u);
  assert.equal(result.timing.mode, 'parallel');
  assert.equal(result.timing.replicaMilliseconds.length, 2);
  assert(result.timing.replicaMilliseconds.every(ms => Number.isFinite(ms) && ms >= 0));
  assert(result.timing.totalMilliseconds >= Math.max(...result.timing.replicaMilliseconds));
  assert.deepEqual(JSON.parse(readFileSync(timingFile(args))), result.timing);
});

test('parallel rejection waits for both children to close and suppresses raw spawn diagnostics', async t => {
  const args = { ...workspace(t), mode: 'auto' };
  const { calls, spawnProcess } = launcher();
  let settled = false;
  const pending = buildServerReplicas(args, { spawnProcess, capacity: capacity() })
    .finally(() => { settled = true; });
  const rejected = assert.rejects(pending, { message: 'Server replica 1 failed (spawn error).' });
  calls[0].child.emit('error', new Error('private process diagnostic'));
  await setImmediate();
  assert.equal(settled, false);
  finish(calls[0], null, null);
  await setImmediate();
  assert.equal(settled, false);
  finish(calls[1], null, null, 'SIGTERM');
  await rejected;
  assert.equal(existsSync(timingFile(args)), false);
});

test('selected mode precedes launch and a failed build reports only its phase', async t => {
  const args = { ...workspace(t), mode: 'auto' };
  const { calls, spawnProcess } = launcher();
  const observations = [];
  const pending = buildServerReplicas(args, {
    spawnProcess, capacity: capacity(),
    onSchedule: mode => observations.push([mode, calls.length]),
  });
  finish(calls[0], null, 73);
  finish(calls[1]);
  await assert.rejects(pending, { message: 'Server replica 1 failed (Cargo build, exit status 73).' });
  assert.deepEqual(observations, [['parallel', 0]]);
  assert.equal(existsSync(timingFile(args)), false);
});

test('the real replica child classifies a missing Git source without running Cargo', t => {
  const { source, output } = workspace(t);
  const script = new URL('../scripts/portable-setup/build-server.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(script), '--source', source, '--output', output],
    { cwd: source, env: { ...process.env, GIT_DIR: join(source, 'absent') }, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 70);
  assert.equal(result.stderr, 'Exact Git source identity required.\n');
  assert.equal(result.stdout, '');
});

test('serial failure does not start the second build or write timing', async t => {
  const args = workspace(t);
  const { calls, spawnProcess } = launcher();
  const pending = buildServerReplicas(args, { spawnProcess, capacity: capacity() });
  finish(calls[0], null, 23);
  await assert.rejects(pending, { message: 'Server replica 1 failed (exit status 23).' });
  assert.equal(calls.length, 1);
  assert.equal(existsSync(timingFile(args)), false);
});

test('invalid or reused roots reject before either command starts', async t => {
  const args = workspace(t);
  const { calls, spawnProcess } = launcher();
  const dependencies = { spawnProcess, capacity: capacity() };
  await assert.rejects(buildServerReplicas({ ...args, mode: 'parallel' }, dependencies), /serial or auto/u);
  await assert.rejects(buildServerReplicas({ ...args, replicaSource: args.source }, dependencies), /distinct/u);
  await assert.rejects(buildServerReplicas({ ...args, replicaSource: join(args.output, 'absent') }, dependencies),
    { code: 'ENOENT' });
  await assert.rejects(buildServerReplicas({ ...args, output: args.source }, dependencies), /External/u);
  mkdirSync(join(args.output, 'build-2'));
  await assert.rejects(buildServerReplicas(args, dependencies), /already exists/u);
  assert.equal(calls.length, 0);
});

test('missing, empty or mismatched server binaries do not qualify', async t => {
  for (const [label, bytes, reason] of [
    ['missing', null, /missing or empty/u],
    ['empty', '', /missing or empty/u],
    ['mismatch', 'different server', /replicas differ/u],
  ]) {
    await t.test(label, async t => {
      const args = { ...workspace(t), mode: 'auto' };
      const { calls, spawnProcess } = launcher();
      const pending = buildServerReplicas(args, { spawnProcess, capacity: capacity() });
      finish(calls[0]);
      finish(calls[1], bytes);
      await assert.rejects(pending, reason);
      assert.equal(existsSync(timingFile(args)), false);
    });
  }
});

test('real Node children produce identical synthetic outputs in separate directories', async t => {
  const args = { ...workspace(t), mode: 'auto' };
  for (const [index, cwd] of [args.source, args.replicaSource].entries()) {
    const binary = binaryPath(join(args.output, 'build-' + (index + 1)));
    writeFileSync(join(cwd, 'scripts', 'portable-setup', 'build-server.mjs'), [
      "import assert from 'node:assert/strict';",
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      'assert.equal(process.cwd(), ' + JSON.stringify(cwd) + ');',
      'assert.deepEqual(process.argv.slice(2), ' + JSON.stringify([
        '--source', cwd, '--output', join(args.output, 'build-' + (index + 1)),
      ]) + ');',
      'mkdirSync(' + JSON.stringify(dirname(binary)) + ', { recursive: true });',
      'writeFileSync(' + JSON.stringify(binary) + ', "synthetic server bytes");',
    ].join('\n'));
  }
  const result = await buildServerReplicas(args, { capacity: capacity() });
  assert.deepEqual(result.binaries.map(file => readFileSync(file, 'utf8')),
    ['synthetic server bytes', 'synthetic server bytes']);
  assert.equal(result.timing.mode, 'parallel');
});
