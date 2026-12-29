import assert from 'node:assert/strict';
import { capture, checkScope, checkoutIdentity, privateCheckout } from './source.mjs';
import { cold, newStem, observe, warm } from './compiler.mjs';

function checker(root, options) {
  const session = options.incremental ? warm(root, options.incremental) : undefined;
  return {
    async check(revision, snapshot) {
      const result = session
        ? await session.check(revision, options.entry)
        : await cold(root, options.checker, options.entry);
      checkScope(result.result, options.scope, snapshot);
      return result;
    },
    close: () => session?.close(),
  };
}

function sameSnapshot(options, root, snapshot) {
  return capture(root, options.scope).id === snapshot.id;
}

export async function checkOnce(root, options, emit, signal) {
  const check = checker(root, options);
  try {
    const snapshot = capture(root, options.scope);
    const checked = await check.check(1, snapshot);
    if (signal.aborted) return 130;
    if (!sameSnapshot(options, root, snapshot)) throw new Error('saved source changed during check');
    emit({ event: 'checked', revision: 1, accepted: checked.result.graph !== null, ...checked });
    return checked.result.graph === null ? 1 : 0;
  } finally {
    await check.close();
  }
}

async function restart(staged, options, task, isCurrent, emit) {
  const { revision, snapshot, checked } = task;
  const expected = checked.result.graph.revision;
  let attempted = false;
  try {
    staged.prepare(snapshot);
    const stagedCheck = await cold(staged.root, options.checker, options.entry);
    if (!isCurrent()) return;
    if (stagedCheck.result.graph?.revision !== expected) throw new Error('staged source does not match the check');
    attempted = true;
    emit({ event: 'restart-started', revision, target: options.target });
    const run = await observe(staged.root, options, 'run', newStem(), expected);
    const current = isCurrent();
    emit({ event: 'restart-stopped', revision, current });
    if (!current) return;
    if (run.status !== 0) {
      emit({ event: 'restart-failed', revision, diagnostics: run.response.diagnostics });
      return;
    }
    emit({ event: 'restarted', revision, results: run.response.results });
  } catch (error) {
    if (error.code === 'cleanup-unconfirmed') {
      if (attempted) emit({ event: 'restart-stop-unconfirmed', revision });
      throw error;
    }
    if (attempted) emit({ event: 'restart-stopped', revision, current: false });
    if (isCurrent()) emit({ event: 'restart-failed', revision, error: error.message });
  }
}

export async function watch(root, options, emit, signal) {
  const staged = options.target && privateCheckout(root, options.scope);
  const check = checker(root, options);
  let observed;
  let revision = 0;
  let next;
  let active;
  let captureFailed = false;
  let fatal;
  const loopStop = new AbortController();
  const stop = () => loopStop.abort();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();

  async function processSnapshot(task) {
    function current() {
      if (loopStop.signal.aborted || revision !== task.revision) return false;
      try {
        return sameSnapshot(options, root, task.snapshot);
      } catch {
        return false;
      }
    }
    let checked;
    try {
      checked = await check.check(task.revision, task.snapshot);
      if (!current()) return;
    } catch (error) {
      if (error.code === 'cleanup-unconfirmed') throw error;
      if (!loopStop.signal.aborted && revision === task.revision) {
        emit({ event: 'unavailable', revision: task.revision, error: error.message });
      }
      return;
    }
    const accepted = checked.result.graph !== null;
    emit({ event: 'checked', revision: task.revision, accepted, ...checked });
    if (accepted && staged) await restart(staged, options, { ...task, checked }, current, emit);
  }

  function tick() {
    if (loopStop.signal.aborted) return;
    let snapshot;
    try {
      snapshot = capture(root, options.scope);
    } catch (error) {
      if (!captureFailed) {
        captureFailed = true;
        observed = undefined;
        next = undefined;
        emit({ event: 'unavailable', revision: ++revision, error: error.message });
      }
      return;
    }
    captureFailed = false;
    if (snapshot.id !== observed) {
      observed = snapshot.id;
      next = { revision: ++revision, snapshot };
      emit({ event: 'pending', revision });
    }
    if (!active && next) {
      const task = next;
      next = undefined;
      active = processSnapshot(task).catch(error => {
        fatal = error;
        stop();
      }).finally(() => {
        active = undefined;
        if (next) tick();
      });
    }
  }

  const timer = setInterval(tick, options.interval);
  try {
    if (!loopStop.signal.aborted) {
      await new Promise(resolve => {
        loopStop.signal.addEventListener('abort', resolve, { once: true });
        tick();
      });
    }
    await active;
    if (fatal) throw fatal;
    emit({ event: 'cancelled', revision });
    return 130;
  } finally {
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
    await check.close();
    if (fatal?.code !== 'cleanup-unconfirmed') staged?.close();
  }
}

export async function compare(root, options, emit, signal) {
  const clean = options.cleanRoot;
  if (clean === root) throw new Error('comparison requires two independent clean checkout roots');
  const identity = checkoutIdentity(root);
  assert.deepEqual(checkoutIdentity(clean), identity, 'clean checkouts must have the same revision');
  const initial = capture(root, options.scope);
  assert.equal(capture(clean, options.scope).id, initial.id, 'saved source snapshots differ');
  const driver = checker(root, options);
  try {
    const development = await driver.check(1, initial);
    const fresh = await cold(clean, options.checker, options.entry);
    if (signal.aborted) return 130;
    assert.deepEqual(development.result, fresh.result, 'development and isolated cold check differ');
    const revision = fresh.result.graph?.revision;
    const stem = newStem();
    const buildLeft = await observe(root, options, 'build', stem, revision);
    if (signal.aborted) return 130;
    const buildRight = await observe(clean, options, 'build', stem, revision);
    if (signal.aborted) return 130;
    if (!revision) {
      assert.equal(buildLeft.status, 3, 'clean build did not reject the checked source');
      assert.equal(buildRight.status, 3);
      const codes = value => value.diagnostics.map(row => row.code);
      assert.deepEqual(codes(buildLeft.response), codes(buildRight.response));
      assert.deepEqual(codes(buildLeft.response), codes(fresh.result.report));
    } else {
      assert.equal(buildLeft.status, 0);
      assert.equal(buildRight.status, 0);
      assert.deepEqual(buildLeft.manifest, buildRight.manifest, 'clean build manifests differ');
      assert.deepEqual(buildLeft.artifacts, buildRight.artifacts, 'clean build artifacts differ');
      const left = await observe(root, options, 'run', stem, revision);
      if (signal.aborted) return 130;
      const right = await observe(clean, options, 'run', stem, revision);
      if (signal.aborted) return 130;
      assert.equal(left.status, 0);
      assert.equal(right.status, 0);
      const results = left.response.results;
      assert.deepEqual(results, right.response.results, 'typed outcomes differ between checkouts');
      assert.ok(results.length > 0 && results.every(row => row.outcome?.kind === 'returned'
        && JSON.stringify(row.outcome) === JSON.stringify(results[0].outcome)), 'targets disagree');
      emit({ event: 'observations', results });
    }
    assert.deepEqual(checkoutIdentity(root), identity);
    assert.deepEqual(checkoutIdentity(clean), identity);
    assert.ok(sameSnapshot(options, root, initial) && sameSnapshot(options, clean, initial));
    emit({ event: 'compared', accepted: revision !== undefined, identity, revision,
      target: options.target, developmentMode: development.mode,
      artifacts: buildLeft.artifacts?.map(({ target, digest }) => ({ target, digest })) ?? [] });
    return revision === undefined ? 1 : 0;
  } finally {
    await driver.close();
  }
}
