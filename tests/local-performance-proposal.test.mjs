import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  admitPatch, baseline, corpus, decide, entry, exactResult, makePlan, proposal, samples, targets,
} from '../scripts/performance-proposal/model.mjs';
import { retireTrial, trial, verifyBuildSource, verifyMaterial } from '../scripts/performance-proposal/trial.mjs';

const digest = 'a'.repeat(64);
const configuration = makePlan('b'.repeat(40), digest, 'correct', [digest, digest, digest, digest, digest]);

const measure = (ns, rssKiB) => ({ ns, rssKiB, correct: true });
const pair = index => ({
  order: index % 2 === 0 ? 'baseline-first' : 'candidate-first',
  baseline: measure(100_000 + index * 100, 60_000),
  candidate: measure(60_000 + index * 100, 60_200),
});
const evidence = () => Object.fromEntries(targets.map(target => [target, {
  correct: true,
  probe: { short: measure(15_000, 59_000), long: measure(150_000, 60_000) },
  fresh: Array.from({ length: samples }, (_, i) => pair(i)),
  heldOut: Array.from({ length: samples }, (_, i) => pair(i)),
}]));

test('the same fixed oracle detects signed wrapping and distinct held-out behavior', () => {
  assert.equal(exactResult(-2147483648, 32767), -2147483648);
  assert.equal(exactResult(2147483647, 16384), -16384);
  assert.equal(exactResult(-1, -2147483648), 0);
  assert.equal(exactResult(9, 0), 0);
  assert.equal(exactResult(2, 32769), 0);
  assert.equal(exactResult(-19, 21799), -414181);
  assert.ok(corpus.fresh.every(([value]) => value >= 0));
  assert.ok(corpus.heldOut.some(([value]) => value < 0));
  assert.notEqual(configuration.freshSha256, configuration.heldOutSha256);
});

test('replay recommends review only when both targets and both workloads pass', () => {
  const good = decide(evidence());
  assert.equal(good.status, 'recommend-review');
  assert.equal(good.review, 'pending');
  assert.ok(good.targets.every(row => row.status === 'passes-local-budget'));
  const tradeoff = evidence();
  for (const pair of tradeoff.webassembly.heldOut) pair.candidate.ns = 96_000;
  const decision = decide(tradeoff);
  assert.equal(decision.status, 'no-recommendation');
  assert.equal(decision.targets[0].status, 'passes-local-budget');
  assert.equal(decision.targets[1].status, 'wall-budget-not-met');
});

test('faster incorrect, memory-regressing, noisy and inconclusive controls do not pass', () => {
  const examples = [
    ['correctness-rejected', row => { row.correct = false; }],
    ['memory-regression', row => { for (const pair of row.heldOut) pair.candidate.rssKiB = 69_000; }],
    ['noisy', row => { row.fresh[0].candidate.ns = 140_000; }],
    ['insufficient-pairs', row => { row.fresh.pop(); }],
    ['insufficient-pairs', row => { row.fresh[1].order = 'baseline-first'; }],
    ['insufficient-pairs', row => { row.heldOut[0].baseline.rssKiB = null; }],
    ['insufficient-evidence', row => { row.probe.long.ns = row.probe.short.ns; }],
  ];
  for (const [status, alter] of examples) {
    const sample = evidence();
    alter(sample.javascript);
    const decision = decide(sample);
    assert.equal(decision.status, 'no-recommendation', status);
    assert.equal(decision.targets[0].status, status);
    assert.equal(decision.targets[1].status, 'passes-local-budget');
  }
});

test('unapproved plans and candidate writes outside the reviewed scalar patch are rejected', () => {
  assert.throws(() => trial({ plan: configuration }, 'bad-approval'), /approve the exact prospective plan/);
  const patch = proposal(configuration);
  assert.equal(admitPatch(configuration, patch), patch.after);
  for (const edited of [
    { ...patch, path: 'tests/cli-performance-prospective-policy-v1.json' },
    { ...patch, paths: [entry, 'scripts/stability-gates/performance.mjs'] },
    { ...patch, after: patch.after.replace('32768', '40000') },
    { ...patch, fixtures: [] },
  ]) {
    assert.throws(() => admitPatch(configuration, edited), /protected material or scope/);
  }
});

test('the review patch and its explicit reverse apply to the same bounded source path', t => {
  const parent = realpathSync(tmpdir());
  const temp = mkdtempSync(join(parent, 'zryna-proposal-patch-'));
  t.after(() => {
    assert.equal(dirname(realpathSync(temp)), parent);
    rmSync(temp, { recursive: true });
  });
  const file = join(temp, entry);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, baseline);
  const candidate = proposal(configuration);
  const apply = input => execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '-'], { cwd: temp, input, windowsHide: true });
  apply(candidate.patch);
  assert.equal(readFileSync(file, 'utf8'), candidate.after);
  apply(candidate.reversePatch);
  assert.equal(readFileSync(file, 'utf8'), baseline);
});

test('the compiler manifest must bind the exact planned source for each variant', () => {
  const manifestFor = sha256 => ({
    graph_sha256: digest, edges: [], sources: [{ id: 0, path: entry, sha256 }],
  });
  const original = manifestFor(configuration.baselineSha256);
  const candidate = manifestFor(configuration.candidateSha256);
  verifyBuildSource(original, configuration.baselineSha256);
  verifyBuildSource(candidate, configuration.candidateSha256);
  for (const invalid of [
    original,
    { ...candidate, sources: [{ ...candidate.sources[0], path: 'another.zry' }] },
    { ...candidate, sources: [...candidate.sources, { id: 1, path: 'extra.zry', sha256: digest }] },
    { ...candidate, edges: [{ importer: entry, target: 'extra.zry' }] },
    { ...candidate, graph_sha256: null },
  ]) {
    assert.throws(() => verifyBuildSource(invalid, configuration.candidateSha256),
      { code: 'SOURCE_IDENTITY_MISMATCH' });
  }
});

test('the measured checkout must contain exactly the expected unfiltered source bytes', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'checked-trial-'));
  const git = (...args) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  try {
    git('init', '--quiet', '--template=');
    const file = join(root, 'main.zry');
    writeFileSync(file, baseline);
    git('-c', 'core.autocrlf=false', 'add', '--', 'main.zry');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=unused', 'commit', '-qm', 'Initial fixture');
    const bytes = Buffer.byteLength(baseline);
    const inventory = { rows: [['main.zry', bytes, '100644', git('rev-parse', 'HEAD:main.zry')]], bytes };
    const remaining = cap => cap;
    assert.deepEqual(verifyMaterial(root, inventory, remaining), { files: 1, bytes: inventory.bytes });
    assert.throws(() => verifyMaterial(root, { ...inventory, rows: [['main.zry', bytes, '100644', 'f'.repeat(40)]] }, remaining),
      /content differs/);
    for (const name of ['../main.zry', '.git/config', '/main.zry', 'main/../main.zry']) {
      assert.throws(() => verifyMaterial(root,
        { rows: [[name, bytes, '100644', inventory.rows[0][3]]], bytes }, remaining), /material changed/);
    }
    assert.throws(() => verifyMaterial(root,
      { rows: [...inventory.rows, ...inventory.rows], bytes: 2 * bytes }, remaining), /material changed/);
    writeFileSync(join(root, 'extra.zry'), baseline);
    assert.throws(() => verifyMaterial(root, inventory, remaining), /material changed/);
    rmSync(join(root, 'extra.zry'));
    writeFileSync(file, baseline.replace('32768', '32767'));
    assert.throws(() => verifyMaterial(root, inventory, remaining), /material changed|content differs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cleanup is limited to the recorded trial directory and preserves mismatched owners', () => {
  const parent = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(parent, 'zryna-local-proposal-'));
  const file = join(scratch, 'result');
  writeFileSync(file, 'private');
  const owner = lstatSync(scratch, { bigint: true });
  try {
    assert.equal(retireTrial(parent, scratch, { dev: owner.dev, ino: owner.ino + 1n }), 'identity-changed');
    assert.equal(retireTrial(dirname(parent), scratch, owner), 'identity-changed');
    assert.equal(readFileSync(file, 'utf8'), 'private');
    assert.equal(retireTrial(parent, scratch, owner), 'removed');
    assert.equal(retireTrial(parent, scratch, owner), 'unconfirmed');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
