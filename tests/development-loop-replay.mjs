import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkedPath, checkoutIdentity, removeOwned } from '../scripts/development-loop/source.mjs';
import { cold } from '../scripts/development-loop/compiler.mjs';
import { comparisonWaitMs, eventBudget, hardStopMs, observeWithin, replayChild, replaceSaved, stages }
  from './development-loop-replay-support.mjs';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const script = fileURLToPath(new URL('../scripts/development-loop.mjs', import.meta.url));
const [checker, compiler, incremental] = process.argv.slice(2).map(path => checkedPath(path));
assert.ok(checker && compiler && process.argv.length <= 5, 'supply absolute checker and compiler paths');

function workspaceFixture(t) {
  const parent = join(root, 'tests');
  const local = mkdtempSync(join(parent, 'development_loop_'));
  let stop;
  t.after(async () => {
    try {
      await stop?.();
    } finally {
      removeOwned(parent, local);
    }
  });
  const child = basename(local);
  const source = 'tests/' + child;
  const entry = source + '/main.zry';
  writeFileSync(join(local, 'main.zry'),
    'import { number } from "./other.zry";\nexport function entry(): i32 { return number(); }\n');
  async function save(file, body) {
    const scratch = join(local, 'save-' + file + '.tmp');
    writeFileSync(scratch, body);
    await replaceSaved(scratch, join(local, file));
  }
  const edit = body => save('other.zry', body);
  writeFileSync(join(local, 'other.zry'), 'export function number(): i32 { return 1; }\n');
  return { source, entry, edit, save, onClose(callback) { stop = callback; } };
}

function client(fixture, args) {
  const observed = replayChild(process.execPath, [script, ...args], root);
  const events = [];
  let stderr = '';
  const stdout = createInterface({ input: observed.child.stdout });
  stdout.on('line', line => events.push(JSON.parse(line)));
  observed.child.stderr.on('data', bytes => { stderr += bytes.toString('utf8'); });
  fixture.onClose(() => observed.stop());
  return {
    events,
    async event(name, revision) {
      const limit = performance.now() + eventBudget(name);
      while (performance.now() < limit) {
        const match = events.find(record => record.event === name
          && (typeof revision === 'function' ? revision(record) : record.revision === revision));
        if (match) return match;
        const ended = observed.outcome();
        assert.ok(!ended, JSON.stringify({ name, revision, ended, stderr, events }));
        await delay(30);
      }
      const watchdog = await observed.stop(hardStopMs);
      assert.fail(JSON.stringify({ name, revision, watchdog, stderr, events }));
    },
    async cancel() {
      assert.deepEqual(await observed.stop(), { status: 130, signal: null, forced: false }, stderr);
      assert.equal(events.at(-1)?.event, 'cancelled');
    },
  };
}

async function compareProcess(cwd, args) {
  const observed = replayChild(process.execPath, [script, ...args], cwd);
  observed.child.stdin.end();
  let text = '';
  let stderr = '';
  observed.child.stdout.on('data', bytes => { if (text.length < 1_048_576) text += bytes.toString('utf8'); });
  observed.child.stderr.on('data', bytes => { if (stderr.length < 1_048_576) stderr += bytes.toString('utf8'); });
  const outcome = await observeWithin(observed.closed, comparisonWaitMs);
  if (!outcome) {
    const watchdog = await observed.terminate();
    assert.fail(JSON.stringify({ operation: 'clean comparison', watchdog, stderr, text }));
  }
  return { ...outcome, text, stderr };
}

const argsFor = (fixture) => ['--scope', fixture.source, '--checker', checker];

test('Windows save retries only transient sharing failures with a finite budget', async () => {
  const transient = Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  let attempts = 0;
  const delays = [];
  await replaceSaved('unused', 'unused', {
    windows: true,
    rename() { if (++attempts < 3) throw transient; },
    wait: async milliseconds => delays.push(milliseconds),
  });
  assert.deepEqual(delays, [40, 80]);
  for (const [windows, code, count] of [[false, 'EPERM', 1], [true, 'ENOENT', 1], [true, 'EBUSY', 25]]) {
    attempts = 0;
    await assert.rejects(replaceSaved('unused', 'unused', {
      windows,
      rename() { attempts += 1; throw Object.assign(new Error(code), { code }); },
      wait: async () => {},
    }), { code });
    assert.equal(attempts, count);
  }
});

test('observer budget accounts for checked stages and the watchdog reaps a stalled child', async () => {
  const read = path => readFileSync(join(root, path), 'utf8');
  assert.ok(read('crates/zryna-driver/src/diagnostic_sessions/native_checks.rs')
    .includes('CHECK_DEADLINE: Duration = Duration::from_secs(' + stages.nativeCheck / 1000 + ')'));
  assert.ok(read('crates/zryna-architecture/src/cargo/process.rs')
    .includes('MAX_CARGO_METADATA_DURATION: Duration = Duration::from_secs(' + stages.metadata / 1000 + ')'));
  const runtime = read('crates/zryna-driver/src/runtime.rs');
  assert.match(runtime, /PROCESS_TIMEOUT: Duration = Duration::from_secs\(5\)/);
  assert.match(runtime, /CLEANUP_RESERVE: Duration = Duration::from_secs\(5\)/);
  assert.equal(eventBudget('restart-stopped', true), 65_000);
  assert.equal(eventBudget('restarted', true), 95_000);
  assert.equal(eventBudget('restart-stopped', false), 45_000);
  assert.equal(comparisonWaitMs, 280_000);
  const stalled = replayChild(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], root);
  const killed = await stalled.stop(20);
  assert.equal(killed.forced, true);
  assert.ok(killed.signal || killed.status !== 0);
  assert.deepEqual(stalled.outcome(), { status: killed.status, signal: killed.signal });
});

test('cold check-only watch reports current edits and cancellation without a compiler', async t => {
  const fixture = workspaceFixture(t);
  const watcher = client(fixture, ['watch', fixture.entry, ...argsFor(fixture), '--stdin-stop', '--interval', '50']);
  const first = await watcher.event('checked', 1);
  assert.equal(first.accepted, true);
  await fixture.edit('export function number(): i32 { return 2; }\n');
  const second = await watcher.event('checked', row => row.revision > first.revision && row.accepted);
  assert.equal(second.accepted, true);
  assert.notEqual(first.result.graph.revision, second.result.graph.revision);
  assert.deepEqual(second.result, (await cold(root, checker, fixture.entry)).result);
  await fixture.edit('export function number(): bool { return 2; }\n');
  const broken = await watcher.event('checked', row => row.revision > second.revision && !row.accepted);
  assert.equal(broken.accepted, false);
  assert.equal(broken.result.graph, null);
  assert.ok(broken.result.report.diagnostics.some(row => row.severity === 'error'));
  await fixture.edit('export function number(): i32 { return 3; }\n');
  const restored = await watcher.event('checked', row => row.revision > broken.revision && row.accepted);
  assert.equal(restored.accepted, true);
  assert.deepEqual(restored.result, (await cold(root, checker, fixture.entry)).result);
  assert.ok(watcher.events.every(row => !row.event.startsWith('restart')));
  await watcher.cancel();
});

if (incremental) {
  test('explicit incremental watch reports changed work and agrees with cold after saved edits', async t => {
    const fixture = workspaceFixture(t);
    const watcher = client(fixture, ['watch', fixture.entry, ...argsFor(fixture),
      '--incremental', incremental, '--stdin-stop', '--interval', '50']);
    const first = await watcher.event('checked', 1);
    assert.equal(first.mode, 'warm');
    await fixture.edit('export function number(): i32 { return 2; }\n');
    const second = await watcher.event('checked', row => row.revision > first.revision && row.accepted);
    assert.equal(second.mode, 'warm');
    assert.ok(second.impact.rechecked.length > 0 && second.impact.reused.length > 0);
    assert.deepEqual(second.result, (await cold(root, checker, fixture.entry)).result);
    await watcher.cancel();
  });
}

const targets = ['javascript', 'webassembly'];
if (process.platform === 'linux') targets.push('native');

for (const target of targets) {
  test(target + ' explicit restart drains the older run, rejects invalid edits, recovers from a failed restart', async t => {
    const fixture = workspaceFixture(t);
    const watcher = client(fixture, ['watch', fixture.entry, ...argsFor(fixture), '--stdin-stop', '--interval', '50',
      '--restart', target, '--compiler', compiler, '--export', 'entry']);
    await watcher.event('restart-started', 1);
    await fixture.edit('export function number(): i32 { return 42; }\n');
    const stopped = await watcher.event('restart-stopped', 1);
    assert.equal(stopped.current, false);
    const restarted = await watcher.event('restarted', row => row.revision > stopped.revision);
    assert.equal(restarted.results[0].outcome.value.value, 42);
    assert.ok(watcher.events.findIndex(row => row.event === 'restart-stopped' && row.revision === 1)
      < watcher.events.findIndex(row => row.event === 'restart-started' && row.revision === restarted.revision));

    await fixture.edit('export function number(): bool { return 42; }\n');
    const broken = await watcher.event('checked', row => row.revision > restarted.revision && !row.accepted);
    await fixture.save('main.zry',
      'import { number } from "./other.zry";\nexport function unexpected(): i32 { return number(); }\n');
    await fixture.edit('export function number(): i32 { return 7; }\n');
    const failed = await watcher.event('restart-failed', row => row.revision > broken.revision);
    assert.ok(failed.diagnostics.some(row => row.severity === 'error'));
    assert.ok(watcher.events.some(row => row.event === 'checked' && row.revision === failed.revision && row.accepted));

    await fixture.save('main.zry',
      'import { number } from "./other.zry";\nexport function entry(): i32 { return number(); }\n');
    const interrupted = await watcher.event('restart-started', row => row.revision > failed.revision);
    await watcher.cancel();
    assert.equal(watcher.events.find(row => row.event === 'restart-stopped'
      && row.revision === interrupted.revision)?.current, false);
    assert.deepEqual(watcher.events.filter(row => row.event === 'restarted').map(row => row.revision),
      [restarted.revision]);
  });
}

function fixtureGit(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '1' },
  });
}

test('two fresh clean checkouts have identical builds and typed target observations', async t => {
  const scratch = tmpdir();
  const parent = checkedPath(scratch, true);
  if (process.platform === 'win32') {
    const alias = scratch.replace(/^[A-Z]:/i, drive => drive.toLowerCase());
    assert.equal(checkedPath(alias, true), realpathSync.native(scratch));
  }
  const temp = mkdtempSync(join(parent, 'devloop-comparison-'));
  const worktrees = [];
  let verified = false;
  t.after(() => {
    if (!verified) {
      t.diagnostic('Retained the private comparison directory after an unverified operation.');
      return;
    }
    for (const worktree of worktrees) {
      assert.equal(dirname(realpathSync(worktree)), temp);
      fixtureGit(root, 'worktree', 'remove', worktree);
    }
    removeOwned(parent, temp);
  });
  const revision = fixtureGit(root, 'rev-parse', '--verify', 'HEAD').trim();
  for (const name of ['left', 'right']) {
    const worktree = join(temp, name);
    fixtureGit(root, 'worktree', 'add', '--detach', worktree, revision);
    worktrees.push(worktree);
    // Let Git refresh the new index before the independent read-only checks.
    assert.equal(fixtureGit(worktree, 'status', '--porcelain=v1', '--untracked-files=all'), '');
  }
  assert.throws(() => checkoutIdentity(join(worktrees[0], 'tests')), /expected the root/);
  const unexpected = join(worktrees[1], 'untracked-comparison-input.txt');
  writeFileSync(unexpected, 'unexpected', { flag: 'wx' });
  assert.throws(() => checkoutIdentity(worktrees[1]), /requires a clean checkout/);
  unlinkSync(unexpected);
  const selected = process.platform === 'linux' ? ['all'] : targets;
  for (const target of selected) {
    const result = await compareProcess(worktrees[0], ['compare',
      'tests/m2-fixtures/valid/main.zry', '--scope', 'tests/m2-fixtures/valid',
      '--checker', checker, '--compiler', compiler, '--clean-root', worktrees[1], '--target', target,
      '--export', 'addWrapsMaximum', '--arg', 'i32:2147483647', '--arg', 'i32:1',
      ...(incremental ? ['--incremental', incremental] : []),
    ]);
    assert.equal(result.status, 0, result.stderr + result.text);
    const [observations, compared] = result.text.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(compared.event, 'compared');
    assert.equal(compared.identity.commit, revision);
    assert.equal(compared.target, target);
    assert.equal(compared.artifacts.length, target === 'all' ? 3 : 1);
    assert.equal(observations.event, 'observations');
    assert.ok(observations.results.length > 0);
    assert.ok(observations.results.every(row => row.outcome.value.value === -2147483648));
  }
  const invalid = 'tests/m2-fixtures/invalid/numeric-condition';
  const rejected = await compareProcess(worktrees[0], ['compare',
    invalid + '/main.zry', '--scope', invalid, '--checker', checker, '--compiler', compiler,
    '--clean-root', worktrees[1], '--target', 'javascript', '--export', 'entry',
  ]);
  assert.equal(rejected.status, 1, rejected.stderr + rejected.text);
  const rejectedEvent = JSON.parse(rejected.text);
  assert.equal(rejectedEvent.event, 'compared');
  assert.equal(rejectedEvent.accepted, false);
  assert.deepEqual(rejectedEvent.artifacts, []);
  verified = true;
});
