import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import test from 'node:test';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { SampleWorkspace } from '../scripts/dev/local-project.mjs';
import { projectCommand } from '../scripts/dev/project-check.mjs';
import { changes, paths, sourceFor } from '../scripts/dev/project-sample.mjs';

const compiler = process.env.ZRYNA_SAMPLE_COMPILER;
const semantic = process.env.ZRYNA_SEMANTIC_EXAMPLE;
const checker = process.env.ZRYNA_NATIVE_CHECK;
const real = { skip: !compiler || !semantic || !checker };
const sample = () => new SampleWorkspace({ compiler, semantic, checker });
const proposal = text => ({ path: 'main.zry', text });
const plan = (workspace, goal, ...list) => workspace.plan(goal, list.map(proposal), { check: true });
const allow = choice => ({ check: true, execute: true, approve: choice.approval });

test('unapproved requests, command payloads, protected files and invalid limits fail before checking', () => {
  const instance = sample();
  assert.throws(() => instance.plan('subtract', [proposal(changes.subtract)]), /approve/);
  for (const path of ['README.md', 'examples.json', 'tests/score.mjs', '../main.zry', 'app/main.zry', '/main.zry']) {
    assert.throws(() => sourceFor({ path, text: changes.subtract }), /outside/);
  }
  assert.throws(() => sourceFor({ ...proposal(changes.subtract), run: 'extra' }), /outside/);
  assert.throws(() => sourceFor(proposal(changes.subtract + '// skip verification')), /outside/);
  assert.throws(() => instance.plan('subtract', [], { check: true }), /three/);
  assert.throws(() => instance.plan('subtract', [proposal(changes.subtract)], { check: true, attempts: 4 }), /budget/);
  assert.throws(() => instance.edit('main.zry', ''), /outside/);
  assert.deepEqual(instance.current.files, {});
});

test('preview and execution permissions are separate, and edits cannot change generated tests', real, async () => {
  const instance = sample();
  const choice = plan(instance, 'subtract', changes.subtract);
  assert.deepEqual(instance.current.files, {});
  assert.equal(choice.task.status, 'review');
  await assert.rejects(instance.apply(choice, { approve: choice.approval, check: true }), /execution/);
  await assert.rejects(instance.apply(choice, { execute: true, check: true }), /approve/);
  await assert.rejects(sample().apply(choice, allow(choice)), /stale/);
  const tampered = structuredClone(choice);
  tampered.alternatives[0]['examples.json'] = '[]';
  await assert.rejects(instance.apply(tampered, allow(choice)), /modified plan/);
  const scratch = () => readdirSync(tmpdir()).filter(name => name.startsWith('zr-app-')).sort();
  const previous = scratch();
  const cancelled = await instance.apply(choice, { ...allow(choice), signal: AbortSignal.abort() });
  assert.equal(cancelled.status, 'interrupted');
  assert.deepEqual(cancelled.failure, { phase: 'planning', reason: 'cancelled' });
  assert.equal(cancelled.before, cancelled.after);
  assert.deepEqual(scratch(), previous);
  const controller = new AbortController();
  const pending = instance.apply(choice, { ...allow(choice), signal: controller.signal });
  assert.equal(scratch().length, previous.length + 1);
  controller.abort();
  const interrupted = await pending;
  assert.equal(interrupted.status, 'interrupted');
  assert.deepEqual(interrupted.failure, { phase: 'checkout', reason: 'cancelled' });
  assert.deepEqual(scratch(), previous);
  assert.deepEqual(instance.current.files, {});
});

test('an unavailable build reports its phase and reason without including command output', real, async () => {
  const instance = new SampleWorkspace({ compiler: semantic, semantic, checker });
  const choice = plan(instance, 'subtract', changes.subtract);
  const failed = await instance.apply(choice, allow(choice));
  assert.equal(failed.status, 'verification-unavailable');
  assert.deepEqual(failed.failure, { phase: 'build', reason: 'command-failed' });
  assert.equal(failed.history.length, 1);
  assert.equal(failed.before, failed.after);
  assert.deepEqual(instance.current.files, {});
});

test('clean creation, bounded repair, update, idempotence, rollback and concurrent edits', real, async t => {
  const instance = sample();
  const wrong = proposal(changes.reverse);
  const failed = instance.plan('subtract', [wrong, proposal(changes.subtract)], { check: true, attempts: 1 });
  const failure = await instance.apply(failed, allow(failed));
  assert.equal(failure.status, 'no-passing-proposal', JSON.stringify(failure));
  assert.equal(failure.history.length, 1);
  assert.equal(failure.history[0].result.correct, false);
  assert.deepEqual(instance.current.files, {});

  assert.equal(failure.history[0].result.reason, 'incorrect-result');
  const creation = plan(instance, 'subtract', changes.typo, changes.subtract);
  const result = await instance.apply(creation, allow(creation));
  assert.equal(result.status, 'accepted', JSON.stringify(result));
  assert.deepEqual(result.history.map(entry => entry.result.correct), [false, true]);
  assert.equal(result.history[1].result.checked, 4);
  assert.deepEqual(result.history[0].result.codes, ['ZRYNA-F1103']);
  assert.equal(result.history[0].advice.code, 'ZRYNA-F1501');
  assert.equal(result.history[0].advice.edits[0].after, '-');
  assert.deepEqual(result.pathScope, paths);
  const before = instance.current;
  assert.equal(before.files['main.zry'], changes.subtract);
  assert.deepEqual(JSON.parse(before.files['examples.json']), creation.task.examples);
  const creationUndo = instance.previewRollback();
  await assert.rejects(instance.apply(creation, allow(creation)), /stale/);
  const rerun = plan(instance, 'subtract', changes.subtract);
  assert.equal((await instance.apply(rerun, allow(rerun))).status, 'already-applied');
  assert.equal(instance.current, before);

  const update = plan(instance, 'positive', changes.positive);
  await t.test('failed, interrupted and expired updates preserve the accepted workspace', async t => {
    const rejected = plan(instance, 'positive', changes.reverse);
    const failure = await instance.apply(rejected, allow(rejected));
    assert.equal(failure.status, 'no-passing-proposal');
    assert.equal(failure.history[0].result.reason, 'incorrect-result');
    assert.equal(instance.current, before);

    const stop = new AbortController();
    const pending = instance.apply(update, { ...allow(update), signal: stop.signal });
    stop.abort();
    const interrupted = await pending;
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.failure.reason, 'cancelled');
    assert.equal(instance.current, before);

    const start = performance.now();
    let calls = 0;
    const clock = t.mock.method(performance, 'now', () => start + (calls++ ? update.maximumMs : 0));
    const expired = await instance.apply(update, allow(update)).finally(() => clock.mock.restore());
    assert.equal(expired.status, 'budget-exhausted');
    assert.deepEqual(expired.failure, { phase: 'planning', reason: 'deadline' });
    assert.equal(instance.current, before);
    assert.deepEqual(instance.previewRollback(), creationUndo);
  });

  const updated = await instance.apply(update, { ...allow(update), captureBuild: true });
  assert.equal(updated.status, 'accepted', JSON.stringify(updated));
  assert.equal(updated.history[0].result.checked, 5);
  assert.equal(updated.history[0].result.build, true);
  assert.match(instance.current.files['README.md'], /missing\(5, 2\).*returns .0/);
  assert.deepEqual(JSON.parse(instance.current.files['examples.json']), update.task.examples);
  const [attempt] = updated.history;
  assert.equal(updated.estimatedContextTokens, update.task.estimatedTokens);
  assert.equal(attempt.bytes, Buffer.byteLength(changes.positive));
  assert(attempt.phases.some(row => row.phase === 'build'));
  for (const elapsed of [updated.elapsedMs, attempt.elapsedMs, ...attempt.phases.map(row => row.elapsedMs)]) {
    assert(Number.isSafeInteger(elapsed) && elapsed >= 0);
  }

  const acceptedUpdate = instance.current;
  await assert.rejects(instance.apply(update, allow(update)), /stale/);
  const updateRerun = plan(instance, 'positive', changes.positive);
  const replay = await instance.apply(updateRerun, allow(updateRerun));
  assert.equal(replay.status, 'already-applied');
  assert.equal(replay.history[0].result, undefined);
  assert.equal(instance.current, acceptedUpdate);
  const revision = instance.current.revision;
  const undo = instance.previewRollback();
  assert.equal(undo.revision, revision);
  assert.equal(undo.restoreRevision, before.revision);
  assert.deepEqual(undo.files, before.files);
  assert.throws(() => instance.rollback(undo), /approve/);
  assert.throws(() => instance.rollback(undo, { approve: update.approval }), /approve/);
  assert.throws(() => instance.rollback(creationUndo, { approve: creationUndo.approval }), /stale/);
  const altered = { ...undo, files: {} };
  assert.throws(() => instance.rollback(altered, { approve: undo.approval }), /modified/);
  assert.equal(instance.current.revision, revision);
  const restored = instance.rollback(undo, { approve: undo.approval });
  assert.deepEqual(restored.files, before.files);
  assert.notEqual(restored.revision, before.revision);
  assert.throws(() => instance.rollback(undo, { approve: undo.approval }), /unavailable/);

  const next = plan(instance, 'positive', changes.positive);
  const pending = instance.apply(next, allow(next));
  instance.edit('main.zry', '');
  assert.equal((await pending).status, 'source-changed');
  assert.equal(instance.current.files['main.zry'], '');
  assert.throws(() => instance.previewRollback(), /unavailable/);
  assert.throws(() => plan(instance, 'positive', changes.positive), /preserve manual edits/);
});

test('a successful command observed after its monotonic deadline is rejected even before the timer fires', async t => {
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const result = projectCommand(tmpdir(), process.execPath, ['-e', 'process.stdout.write("success")'],
    new AbortController().signal, 'build');
  // Model a blocked owner event loop without waiting 60 seconds or racing process startup.
  now += 60_001;
  await assert.rejects(result, error => {
    assert.deepEqual(error.details(), { phase: 'build', reason: 'command-timeout', scratchRetained: true });
    return true;
  });
});

test('the close watchdog reports retained scratch when the direct child has not closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kill = t.mock.method(ChildProcess.prototype, 'kill');
  const result = projectCommand(tmpdir(), process.execPath, ['-e', 'process.stdout.write("complete")'],
    new AbortController().signal, 'build');
  t.mock.timers.tick(65_000);
  await assert.rejects(result, error => {
    assert.deepEqual(error.details(), { phase: 'cleanup', reason: 'close-unconfirmed', scratchRetained: true });
    return true;
  });
  assert.equal(kill.mock.calls.at(-1)?.arguments[0], 'SIGKILL');
});

test('a command with excessive output reports unconfirmed scratch cleanup', async () => {
  const result = projectCommand(tmpdir(), process.execPath, ['-e', 'process.stdout.write("x".repeat(1048577))'],
    new AbortController().signal, 'build');
  await assert.rejects(result, error => {
    assert.deepEqual(error.details(), { phase: 'build', reason: 'output-limit', scratchRetained: true });
    assert(!JSON.stringify(error.details()).includes(tmpdir()));
    return true;
  });
});

test('the approved project deadline includes revalidation before verification starts', real, async t => {
  const instance = sample();
  const before = instance.current;
  const choice = plan(instance, 'subtract', changes.subtract);
  const originalPlan = instance.plan.bind(instance);
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  t.mock.method(instance, 'plan', (...args) => {
    const reviewed = originalPlan(...args);
    now += choice.maximumMs + 1;
    return reviewed;
  });

  const result = await instance.apply(choice, allow(choice));
  assert.equal(result.status, 'budget-exhausted', JSON.stringify(result));
  assert.deepEqual(result.failure, { phase: 'planning', reason: 'deadline' });
  assert.equal(result.history.length, 0);
  assert.equal(instance.current, before);
});

test('an already verified candidate cannot publish after final revalidation exceeds its budget', real, async t => {
  const instance = sample();
  const before = instance.current;
  const choice = plan(instance, 'subtract', changes.subtract);
  const once = ChildProcess.prototype.once;
  let closedLastRun = false;
  t.mock.method(ChildProcess.prototype, 'once', function(event, listener) {
    if (event !== 'close' || !this.spawnargs.includes('sample-case-3')) {
      return once.call(this, event, listener);
    }
    return once.call(this, event, (...args) => {
      listener(...args);
      closedLastRun = true;
    });
  });
  const start = performance.now();
  let readsAfterRun = 0;
  // Admit the verification result, then model time spent in the synchronous tool-identity check.
  t.mock.method(performance, 'now', () => closedLastRun && ++readsAfterRun > 1
    ? start + choice.maximumMs + 1 : start);

  const result = await instance.apply(choice, allow(choice));
  assert.equal(result.status, 'budget-exhausted', JSON.stringify(result));
  assert.deepEqual(result.failure, { phase: 'verify-identity', reason: 'deadline' });
  assert.equal(result.history.length, 1);
  assert.equal(result.history[0].result.correct, true);
  assert.equal(instance.current, before);
});
