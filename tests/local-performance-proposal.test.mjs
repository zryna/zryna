import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import './performance-proposal-controls.test.mjs';
import {
  admitPatch, baseline, corpus, decide, entry, exactResult, makePlan, proposal, samples, targets,
} from '../scripts/performance-proposal/model.mjs';
import { trial, verifyBuildSource, verifyMaterial } from '../scripts/performance-proposal/trial.mjs';
import { retireTrial, runTrialChild } from '../scripts/performance-proposal/lifecycle.mjs';

const digest = 'a'.repeat(64);
const configuration = makePlan('b'.repeat(40), digest, 'correct', Array(7).fill(digest));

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

test('unapproved plans and candidate writes outside the reviewed scalar patch are rejected', async () => {
  await assert.rejects(trial({ plan: configuration }, 'bad-approval'), /approve the exact prospective plan/);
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

test('the measured checkout must contain exactly the expected unfiltered source bytes', async () => {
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
    assert.deepEqual(await verifyMaterial(root, inventory, remaining), { files: 1, bytes: inventory.bytes });
    await assert.rejects(verifyMaterial(root, { ...inventory, rows: [['main.zry', bytes, '100644', 'f'.repeat(40)]] }, remaining),
      /content differs/);
    for (const name of ['../main.zry', '.git/config', '/main.zry', 'main/../main.zry']) {
      await assert.rejects(verifyMaterial(root,
        { rows: [[name, bytes, '100644', inventory.rows[0][3]]], bytes }, remaining), /material changed/);
    }
    await assert.rejects(verifyMaterial(root,
      { rows: [...inventory.rows, ...inventory.rows], bytes: 2 * bytes }, remaining), /material changed/);
    writeFileSync(join(root, 'extra.zry'), baseline);
    await assert.rejects(verifyMaterial(root, inventory, remaining), /material changed/);
    rmSync(join(root, 'extra.zry'));
    writeFileSync(file, baseline.replace('32768', '32767'));
    await assert.rejects(verifyMaterial(root, inventory, remaining), /material changed|content differs/);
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

test('child deadline kills a process that ignores graceful termination', { timeout: 5000 }, async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'zryna-proposal-deadline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const start = performance.now();
  await assert.rejects(runTrialChild(process.execPath, ['-e', [
    "process.on('SIGTERM', () => {});",
    "require('node:fs').writeFileSync('ready', 'started');",
    'setInterval(() => {}, 1000);',
  ].join('\n')], { cwd: root, timeout: 800 }), { code: 'ETIMEDOUT', cleanupUnconfirmed: true });
  assert.equal(readFileSync(join(root, 'ready'), 'utf8'), 'started');
  assert(performance.now() - start < 4000);
});

test('unframed compiler exit cannot confirm cleanup, including exit zero', async () => {
  for (const status of [0, 1]) {
    await assert.rejects(runTrialChild(process.execPath, ['-e', 'process.exitCode = ' + status],
      { cwd: tmpdir(), timeout: 5000, compiler: true }), { code: status, cleanupUnconfirmed: true });
  }
});

test('compiler cleanup failure preserves the original diagnostic and private checkout', { timeout: 15000 }, async t => {
  const parent = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(parent, 'zryna-proposal-child-'));
  const trace = join(fixture, 'scratch-path');
  const repo = join(fixture, 'repo');
  t.after(() => {
    try {
      const scratch = readFileSync(trace, 'utf8');
      retireTrial(parent, scratch, lstatSync(scratch, { bigint: true }));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    rmSync(fixture, { recursive: true, force: true });
  });
  const source = new URL('../scripts/', import.meta.url);
  const module = join(repo, 'scripts', 'performance-proposal', 'trial.mjs');
  mkdirSync(dirname(module), { recursive: true });
  copyFileSync(new URL('local-performance-proposal.mjs', source), join(repo, 'scripts', 'local-performance-proposal.mjs'));
  for (const name of ['trial', 'model', 'lifecycle', 'worker', 'material', 'sampling']) {
    const file = name + '.mjs';
    copyFileSync(new URL('performance-proposal/' + file, source), join(dirname(module), file));
  }
  writeFileSync(join(repo, 'build'), [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.writeFileSync(" + JSON.stringify(trace) + ", path.dirname(process.cwd()));",
    "fs.writeFileSync('possible-output', 'preserved');",
    "console.log(JSON.stringify({version: 1, ok: false, command: 'build', diagnostics: [{code: 'ZRYNA-C4205'}]}));",
    "process.exitCode = 6;",
  ].join('\n'));
  const git = (...args) => execFileSync('git', args, {
    cwd: repo, stdio: 'ignore', windowsHide: true,
  });
  git('init', '--quiet', '--template=');
  git('-c', 'core.autocrlf=false', 'add', '--', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=unused', 'commit', '-qm', 'Trial fixture');

  const { inspect, trial: run } = await import(pathToFileURL(module).href);
  const reviewed = await inspect(process.execPath, 'correct');
  assert.equal(reviewed.plan.clientSha256.length, 7);
  const helper = readFileSync(join(dirname(module), 'lifecycle.mjs'));
  assert(reviewed.plan.clientSha256.includes(createHash('sha256').update(helper).digest('hex')));
  const result = await run(reviewed, reviewed.plan.approval);
  assert.deepEqual(result.error, { kind: 'trial-unavailable', phase: 'baseline-compile-javascript',
    diagnostics: ['ZRYNA-C4205'] });
  assert.equal(result.cleanup, 'unconfirmed');
  assert.equal(result.decision.status, 'no-recommendation');
  assert.equal(readFileSync(join(readFileSync(trace, 'utf8'), 'checkout', 'possible-output'), 'utf8'), 'preserved');
});
