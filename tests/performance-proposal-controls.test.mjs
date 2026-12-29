import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { admitPatch, controls, decide, makePlan, proposal } from '../scripts/performance-proposal/model.mjs';
import { cachedScale, measure, paired } from '../scripts/performance-proposal/sampling.mjs';

const digest = 'a'.repeat(64);
const plan = variant => makePlan('b'.repeat(40), digest, variant, Array(7).fill(digest));

test('resource controls bind the combined source and execution policy before any measurements', () => {
  const direct = plan('correct');
  const cached = plan('cached');
  const interrupted = plan('interrupted');
  assert.equal(cached.control.bytes, 24 * 1024 ** 2);
  assert.equal(interrupted.control.pair, 5);
  assert.equal(direct.control, undefined);
  assert.deepEqual(cached.budgets, direct.budgets);
  assert.deepEqual(interrupted.budgets, direct.budgets);
  assert.equal(new Set([cached.approval, direct.approval, interrupted.approval]).size, 3);
  for (const configuration of [cached, interrupted]) {
    const patch = proposal(configuration);
    assert.equal(patch.restore, 'direct');
    assert.equal(admitPatch(configuration, patch), proposal(direct).after);
    assert.throws(() => admitPatch(direct, patch), /protected material/);
    assert.throws(() => admitPatch(configuration, proposal(direct)), /protected material/);
    assert.throws(() => admitPatch(configuration, { ...patch, execution: {} }), /protected material/);
  }
  assert.throws(() => plan('constructor'), /unrecognized/);
});

test('the direct-mapped cache distinguishes signed keys on collision and bypasses invalid counts', () => {
  const calls = [];
  const cache = cachedScale((value, count) => {
    calls.push([value, count]);
    return count < 1 || count > 32768 ? 0 : Math.imul(value, count);
  });
  const value = -2147483647;
  const other = value + controls.cached.slots;
  assert.equal(cache.scale(value, 3), Math.imul(value, 3));
  assert.equal(cache.scale(value, 3), Math.imul(value, 3));
  assert.notEqual(Math.imul(value, 3), Math.imul(other, 3));
  assert.equal(cache.scale(other, 3), Math.imul(other, 3));
  assert.equal(cache.scale(value, 3), Math.imul(value, 3));
  assert.equal(cache.scale(-1, 2), -2);
  assert.equal(cache.scale(-1, 2), -2);
  for (const count of [-1, 0, 32769]) assert.equal(cache.scale(-1, count), 0);
  assert.equal(calls.length, 7);
  assert.deepEqual(cache.stats, { bytes: 25165824, hits: 2, misses: 4, collisions: 2, bypasses: 3 });
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'proposal-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'scale.mjs');
  const source = 'export function scale(a,b) { return b < 1 || b > 32768 ? 0 : Math.imul(a,b); }';
  writeFileSync(file, source, { flag: 'wx' });
  const sha256 = createHash('sha256').update(source).digest('hex');
  return { root, artifact: { file, sha256, target: 'javascript' } };
}

test('a candidate cache reports actual activity without touching baseline observations', async t => {
  const { root, artifact } = fixture(t);
  for (const candidate of [false, true]) {
    const observed = await measure(root, artifact, 'heldOut', plan('cached'), ms => ms, candidate);
    assert.equal(observed.correct, true);
    if (!candidate) assert.equal(observed.cache, undefined);
    else {
      assert.equal(observed.cache.bytes, 25165824);
      assert(observed.cache.hits > 0 && observed.cache.misses > 0 && observed.cache.bypasses > 0);
      assert(observed.rssKiB > 0);
    }
  }
});

test('only the planned final worker exit leaves an incomplete pair and no candidate observation', async t => {
  const { root, artifact } = fixture(t);
  const pairs = [];
  const selected = plan('interrupted');
  await paired(root, { baseline: artifact, candidate: artifact }, 'fresh', selected, ms => ms, pairs);
  assert.equal(pairs.length, 5);
  assert(pairs.slice(0, 4).every(pair => pair.baseline.correct && pair.candidate.correct && !pair.interruption));
  assert.equal(pairs[4].baseline.correct, true);
  assert(!Object.hasOwn(pairs[4], 'candidate'));
  assert.equal(pairs[4].interruption.exitCode, 86);
  const probe = { short: { correct: true, ns: 1 }, long: { correct: true, ns: 10 } };
  const result = decide({ javascript: { correct: true, probe, fresh: pairs } });
  assert.equal(result.targets[0].fresh.status, 'insufficient-pairs');
  assert.equal(result.status, 'no-recommendation');
  await assert.rejects(measure(root, { ...artifact, sha256: digest }, 'fresh', selected, ms => ms, true, 5),
    error => error.code !== 86 && error.message === 'trial child failed');
});

test('worker output cannot be hidden behind an expected interruption code', async t => {
  for (const stream of ['stdout', 'stderr']) {
    const { root, artifact } = fixture(t);
    const source = "process." + stream + ".write('unexpected');\n"
      + 'export function scale(a,b) { return b < 1 || b > 32768 ? 0 : Math.imul(a,b); }';
    writeFileSync(artifact.file, source);
    artifact.sha256 = createHash('sha256').update(source).digest('hex');
    await assert.rejects(measure(root, artifact, 'heldOut', plan('interrupted'), ms => ms, true, 5),
      error => error.code === 86 && error.cleanupUnconfirmed === false);
  }
});

test('an early exit or wrong batch cannot masquerade as the final interruption', async t => {
  for (const source of [
    'process.exit(86); export function scale() {}',
    'export function scale() { return 99; }',
  ]) {
    const { root, artifact } = fixture(t);
    writeFileSync(artifact.file, source);
    artifact.sha256 = createHash('sha256').update(source).digest('hex');
    await assert.rejects(measure(root, artifact, 'fresh', plan('interrupted'), ms => ms, true, 5),
      error => error.code === 86 && error.cleanupUnconfirmed === false);
  }
});
