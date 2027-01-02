import { withoutDriverTransfer } from './ci-driver-transfer-cases.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parseDocument } from 'yaml';
import { validateM3Registry, loadAndValidateM3Conformance, workspaceRoot } from '../scripts/check-m3-conformance.mjs';
import { QUICK, FULL, validateCommands, runCommand, canPairM3Commands, m3ScratchRootsSafe, splitM3Commands, runM3Pair } from '../scripts/lib/m3-gates.mjs';

const bytes = readFileSync(resolve(workspaceRoot, 'tests/m3-conformance-v1.json'));
const workflow = parseDocument(readFileSync(resolve(workspaceRoot, '.github/workflows/ci.yml'), 'utf8'));
assert.deepEqual(workflow.errors, []);
const workflowAtBoundary = withoutDriverTransfer(workflow.toJS());

function validateWorkflow(candidate) {
  const jobs = candidate.jobs;
  const platform = jobs['m3-platform'];
  assert.deepEqual(Object.keys(platform).sort(), ['name', 'runs-on', 'steps', 'strategy', 'timeout-minutes']);
  assert.equal(platform.name, 'm3 (${{ matrix.os }})');
  assert.equal(platform['runs-on'], '${{ matrix.os }}');
  assert.equal(platform['timeout-minutes'], 40);
  assert.deepEqual(platform.strategy, { 'fail-fast': false, matrix: { os: ['ubuntu-latest', 'windows-latest'] } });
  assert.deepEqual(platform.steps, jobs['m2-platform'].steps.map(step =>
    step.run === 'pnpm m2:check' ? { run: 'pnpm m3:check', env: {
      CARGO_BUILD_JOBS: 3, RUST_TEST_THREADS: 3,
    } } : step));
  assert.deepEqual(jobs.m3, {
    name: 'm3', if: 'always()', needs: ['m0', 'm2', 'm3-platform'], 'runs-on': 'ubuntu-latest',
    steps: [{ name: 'Verify complete M3 gate', env: {
      M0_RESULT: '${{ needs.m0.result }}', M2_RESULT: '${{ needs.m2.result }}',
      PLATFORM_RESULT: '${{ needs.m3-platform.result }}',
    }, run: 'test "$M0_RESULT" = success && test "$M2_RESULT" = success && test "$PLATFORM_RESULT" = success' }],
  });
  assert.deepEqual(jobs.m2.needs, ['m0', 'm2-platform']);
  assert.deepEqual(jobs.m0.needs,
    ['fast-contracts', 'owned-data-quick', 'preflight', 'rust', 'adapter', 'route-contracts', 'provider-conformance-v4']);
  const pkg = JSON.parse(readFileSync(resolve(workspaceRoot, 'package.json')));
  for (const [name, file] of [['quick', 'quick'], ['check', 'conformance']]) {
    assert.equal(pkg.scripts[`m3:${name}`], `node scripts/run-m3-${file}.mjs`);
  }
  assert.equal(pkg.scripts['m3:registry'], 'node scripts/check-m3-conformance.mjs && node --test tests/m3-conformance.test.mjs');
}

test('fixed registry binds observations and phase-owned oracles', () => {
  const registry = loadAndValidateM3Conformance();
  assert.equal(registry.valid.length, 15); assert.equal(registry.invalid.length, 4);
  assert.equal(registry.evidence.length, 18);
  assert.equal(registry.faults.length, 26);
  assert.equal(registry.runtimeInvalid.length, 2);
  assert.deepEqual(registry.targetOrder, ['javascript', 'webassembly', 'native']);
});
test('removed, duplicated, substituted and self-derived oracle claims reject', () => {
  for (const mutate of [
    r => r.faults.pop(), r => r.faults.push(r.faults[0]),
    r => { r.faults[0].expected.code = 'ZRYNA-R3006'; },
    r => { r.faults[1].trace.pop(); }, r => { r.faults[1].trace[0].place += 1; },
    r => { r.faults[1].trace.reverse(); }, r => { r.faults[1].fault.ordinal += 1; },
    r => r.valid.pop(), r => r.valid.push(r.valid[0]), r => r.invalid.pop(),
    r => { r.valid[0].expected = 66; }, r => { r.invalid[0].phase = 'execution'; },
    r => { r.invalid[0].code = 'ZRYNA-M9999'; }, r => r.evidence.pop(),
    r => { r.fixtures[0].path = '../outside.zry'; }, r => r.fixtures.reverse(),
    r => { r.valid[0].expected = 'javascript-output'; }, r => { r.unknown = true; },
  ]) {
    const changed = JSON.parse(bytes); mutate(changed);
    assert.throws(() => validateM3Registry(JSON.stringify(changed)), /frozen oracle/);
  }
  assert.throws(() => validateM3Registry(Buffer.alloc(65537)), /bounded registry/);
});
test('changed, missing and unregistered fixture bytes reject', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'zryna-m3-registry-'));
  try {
    const dir = resolve(root, 'tests/m3-fixtures/conformance');
    mkdirSync(resolve(root, 'tests/m3-fixtures'), { recursive: true });
    cpSync(resolve(workspaceRoot, 'tests/m3-fixtures/conformance'), dir, { recursive: true });
    const pair = resolve(dir, 'pair.zry'); writeFileSync(pair, 'changed');
    assert.throws(() => validateM3Registry(bytes, root), /pair/);
    rmSync(pair); assert.throws(() => validateM3Registry(bytes, root), /ENOENT/);
    cpSync(resolve(workspaceRoot, 'tests/m3-fixtures/conformance/pair.zry'), pair);
    writeFileSync(resolve(dir, 'unregistered.zry'), '');
    assert.throws(() => validateM3Registry(bytes, root), /unregistered/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('quick and full commands cannot omit or weaken evidence', () => {
  for (const [commands, full] of [[QUICK, false], [FULL, true]]) {
    validateCommands(commands, full);
    for (const changed of [commands.slice(1), [...commands].reverse(), [...commands, commands[0]]]) {
      assert.throws(() => validateCommands(changed, full), /frozen inventory/);
    }
    const changed = structuredClone(commands); changed[0].args.push('--skip');
    assert.throws(() => validateCommands(changed, full), /frozen inventory/);
  }
  for (const id of ['ownership-ir-boundaries', 'ownership-source-boundaries']) {
    assert(FULL.some(c => c.id === id && c.args.includes('--include-ignored')));
  }
});
test('failed spawn, signal, nonzero status and zero-test filters reject', () => {
  const entry = { id: 'negative', executable: 'cargo', args: ['test'], timeout: 1 };
  for (const result of [
    { error: new Error('timeout') }, { status: null, signal: 'SIGTERM' }, { status: 1 },
    { status: 0, stdout: 'test result: ok. 0 passed; 0 failed;' },
  ]) assert.throws(() => runCommand(entry, () => result));
  runCommand(entry, (_exe, _args, options) => {
    assert.equal(options.shell, false); assert.equal(options.windowsHide, true);
    return { status: 0, stdout: 'test result: ok. 1 passed; 0 failed;' };
  });
});
test('Linux/Windows aggregate retains M0-M2 and rejects bypasses', () => {
  validateWorkflow(structuredClone(workflowAtBoundary));
  for (const mutate of [
    w => w.jobs.m3.needs.pop(), w => { w.jobs.m3.if = 'success()'; },
    w => { w.jobs.m3.steps[0].run += ' || true'; },
    w => { w.jobs['m3-platform'].if = 'false'; },
    w => { w.jobs['m3-platform']['continue-on-error'] = true; },
    w => w.jobs['m3-platform'].strategy.matrix.os.pop(),
    w => { w.jobs['m3-platform'].steps.at(-1).run = 'pnpm m3:quick'; },
    w => { w.jobs['m3-platform'].steps.at(-1).env.CARGO_BUILD_JOBS += 1; },
    w => { w.jobs['m3-platform'].steps.at(-1).env.RUST_TEST_THREADS += 1; },
    w => { w.jobs['m3-platform'].steps.at(-1)['continue-on-error'] = true; },
    w => w.jobs.m0.needs.pop(), w => w.jobs.m2.needs.pop(),
  ]) { const changed = structuredClone(workflowAtBoundary); mutate(changed); assert.throws(() => validateWorkflow(changed)); }
});

const pairIds = ['candidate-fixed-oracles', 'public-profile-corpus'];
const success = id => ({
  status: 0, signal: null, error: null,
  stdout: id + '\ntest result: ok. 1 passed; 0 failed;\n', stderr: id + ' diagnostic\n',
});

function capturePair(t) {
  const out = [], err = [];
  const log = t.mock.method(console, 'log', line => { out.push(line + '\n'); });
  function capture(stream, messages) {
    const write = stream.write.bind(stream);
    return t.mock.method(stream, 'write', (chunk, ...args) => {
      // Let the test runner forward its binary events to the parent.
      if (typeof chunk !== 'string') return write(chunk, ...args);
      messages.push(chunk);
      return true;
    });
  }
  const stdout = capture(process.stdout, out);
  const stderr = capture(process.stderr, err);
  return { out, err, restore() { stderr.mock.restore(); stdout.mock.restore(); log.mock.restore(); } };
}

test('M3 overlap requires a measured host configuration and respects serial limits', () => {
  for (const host of ['linux', 'win32']) {
    const available = 8 * 1024 ** 3;
    assert(canPairM3Commands(host, 'x64', 16, '2', available));
    for (const bytes of [undefined, NaN, Infinity, 0, available - 1]) {
      assert(!canPairM3Commands(host, 'x64', 16, '2', bytes));
    }
    for (const count of [undefined, NaN, 0, 1, 4, 7]) assert(!canPairM3Commands(host, 'x64', count, '2', available));
    for (const value of [undefined, '', '0', '1', '02', '2s', '3', '8']) {
      assert(!canPairM3Commands(host, 'x64', 16, value, available));
    }
    assert(!canPairM3Commands(host, 'arm64', 16, '2', available));
  }
  assert(!canPairM3Commands('darwin', 'x64', 16, '2', 8 * 1024 ** 3));
});

test('M3 requires known scratch directories outside the checkout for both commands', () => {
  const outside = resolve(workspaceRoot, '..');
  const windows = { TMP: outside, TEMP: outside };
  assert(m3ScratchRootsSafe('win32', windows));
  assert(m3ScratchRootsSafe('linux', { TMPDIR: outside }));
  assert(!m3ScratchRootsSafe('win32', {}));
  for (const invalid of [undefined, '', 'relative', workspaceRoot, resolve(workspaceRoot, 'scripts')]) {
    assert(!m3ScratchRootsSafe('win32', { ...windows, TMP: invalid }));
    assert(!m3ScratchRootsSafe('win32', { ...windows, TEMP: invalid }));
    if (invalid !== undefined) {
      assert(!m3ScratchRootsSafe('win32', { ...windows, SystemTemp: invalid }));
      assert(!m3ScratchRootsSafe('linux', { TMPDIR: invalid }));
    }
  }
});

test('M3 keeps every command before and after the pair exactly once', () => {
  const extra = { id: 'additional-quick-check' };
  for (const list of [QUICK, FULL, [...QUICK, extra], [extra, ...FULL]]) {
    const [before, after] = splitM3Commands(list);
    assert.deepEqual([...before.map(entry => entry.id), ...pairIds, ...after.map(entry => entry.id)],
      list.map(entry => entry.id));
  }
  assert.throws(() => splitM3Commands([QUICK[2], extra, QUICK[3]]), /adjacent/);
  assert.throws(() => splitM3Commands([QUICK[3]]), /adjacent/);
});

test('M3 drains both workers before replaying each stream in registry order', async t => {
  const children = new Map();
  const capture = capturePair(t);
  try {
    const pending = runM3Pair(id => {
      const child = new EventEmitter();
      children.set(id, child);
      return child;
    });
    assert.deepEqual([...children.keys()], pairIds);
    const [first, second] = children.values();
    second.emit('message', success(pairIds[1]));
    second.emit('exit', 0);
    first.emit('message', success(pairIds[0]));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(capture.out, []);
    assert.deepEqual(capture.err, []);
    first.emit('exit', 0);
    await pending;
    assert.equal(capture.out.join(''), pairIds.map(id => '[m3] ' + id + '\n' + success(id).stdout).join(''));
    assert.equal(capture.err.join(''), pairIds.map(id => success(id).stderr).join(''));
  } finally { capture.restore(); }
});

test('M3 rejects failed commands and invalid workers on either side after both exits', async t => {
  const cases = [
    (child, result) => child.emit('message', { ...result, status: 1 }),
    (child, result) => child.emit('message', { ...result, signal: 'SIGTERM' }),
    (child, result) => child.emit('message', { ...result, error: { code: 'ENOBUFS', message: 'limit' } }),
    (child, result) => child.emit('message', { ...result, error: { code: 'ETIMEDOUT', message: 'deadline' } }),
    (child, result) => child.emit('message', { ...result, stdout: 'test result: ok. 0 passed; 0 failed;' }),
    (child, result) => child.emit('message', { ...result, stderr: 7 }),
    child => child.emit('message', null),
    child => child.emit('messageerror', new Error('invalid message')),
    () => {},
    (child, result) => { child.emit('message', result); child.emit('message', result); },
    (child, result) => { child.emit('message', result); child.emit('error', new Error('late failure')); },
    (child, result) => { child.emit('message', result); return 1; },
  ];
  const capture = capturePair(t);
  try {
    for (const bad of [0, 1]) for (const fail of cases) {
      const children = [];
      let settled = false;
      const pending = runM3Pair(() => {
        const child = new EventEmitter();
        children.push(child);
        return child;
      }).finally(() => { settled = true; });
      const rejection = assert.rejects(pending);
      assert.equal(children.length, 2);
      const code = fail(children[bad], success(pairIds[bad]));
      children[bad].emit('exit', code === 1 ? 1 : 0);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false);
      children[1 - bad].emit('message', success(pairIds[1 - bad]));
      children[1 - bad].emit('exit', 0);
      await rejection;
    }
  } finally { capture.restore(); }
});

test('a failed second M3 launch still waits for the first worker', async t => {
  const first = new EventEmitter();
  let settled = false;
  const capture = capturePair(t);
  try {
    const pending = runM3Pair(id => {
      if (id === pairIds[1]) throw new Error('cannot launch second worker');
      return first;
    }).finally(() => { settled = true; });
    const rejection = assert.rejects(pending);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    first.emit('message', success(pairIds[0]));
    first.emit('exit', 0);
    await rejection;
  } finally { capture.restore(); }
});
