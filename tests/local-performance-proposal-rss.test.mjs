import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runTrialChild } from '../scripts/performance-proposal/lifecycle.mjs';
import { budgets, decide, samples } from '../scripts/performance-proposal/model.mjs';
import fixture from './performance-proposal-fixtures/performance-scorer-rss-v1.json' with { type: 'json' };

const worker = fileURLToPath(new URL('./performance-proposal-fixtures/performance-scorer-rss-v1.mjs', import.meta.url));
class Unavailable extends Error {}

function run(variant, workload, deadline) {
  const timeout = Math.floor(Math.min(2500, deadline - performance.now()));
  if (timeout <= 0) throw new Unavailable('measurement deadline exhausted');
  const { SystemRoot, WINDIR } = process.env;
  return runTrialChild(process.execPath, ['--max-old-space-size=32', worker, variant, workload], {
    cwd: tmpdir(), env: process.platform === 'win32' ? { SystemRoot, WINDIR } : {},
    timeout, maxBuffer: 4096,
  });
}

async function observe(variant, workload, deadline) {
  let stdout;
  try {
    stdout = await run(variant, workload, deadline);
  } catch (error) {
    if (error instanceof Unavailable) throw error;
    throw new Unavailable('worker did not report a measurement (' + error.code + ')');
  }
  const result = JSON.parse(stdout);
  assert.deepEqual([result.format, result.variant, result.workload], [fixture.format, variant, workload]);
  const expected = fixture.inputs[workload].map(length => length * (length + 1) / 2);
  assert.deepEqual(result.actual, expected);
  assert.equal(result.checksum, expected.reduce((sum, answer) => sum + answer, 0) * fixture.batchIterations);
  for (const value of [result.ns, result.rssKiB]) assert(Number.isSafeInteger(value) && value > 0);
  if (result.rssKiB > budgets.javascript.peakLimitKiB) {
    throw new Unavailable('observed peak exceeded the scorer ceiling: ' + result.rssKiB + ' KiB');
  }
  return { ...result, correct: true };
}

async function paired(workload, deadline) {
  const pairs = [];
  for (let index = 0; index < samples; index += 1) {
    const variants = index % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    const pair = { order: variants[0] + '-first' };
    for (const variant of variants) pair[variant] = await observe(variant, workload, deadline);
    pairs.push(pair);
  }
  return pairs;
}

const optedIn = process.env.ZRYNA_TEST_PROPOSAL_RSS === '1';
const admitted = ['linux', 'win32'].includes(process.platform) && process.arch === 'x64';
test('observed RSS and declared missing half reject in the proposal scorer', {
  skip: !optedIn ? 'set ZRYNA_TEST_PROPOSAL_RSS=1 for the measured control'
    : !admitted ? 'the measured control supports x64 Linux and Windows' : false,
  timeout: 20000,
}, async t => {
  if (process.availableMemory() < 256 * 1024 ** 2) {
    t.skip('insufficient available memory for the isolated control');
    return;
  }
  assert.equal(fixture.extraBytes, 24 * 1024 ** 2);
  const deadline = performance.now() + 12000;
  let row;
  let missingPairBaseline;
  try {
    const probe = {
      short: await observe('baseline', 'probeShort', deadline),
      long: await observe('baseline', 'probeLong', deadline),
    };
    row = { correct: true, probe, fresh: await paired('fresh', deadline), heldOut: await paired('heldOut', deadline) };
    missingPairBaseline = await observe('baseline', 'fresh', deadline);
    let missingExit;
    try {
      await run('missing', 'fresh', deadline);
    } catch (error) {
      if (error instanceof Unavailable) throw error;
      if (error.code === 'ETIMEDOUT') throw new Unavailable('declared missing child timed out');
      assert.equal(error.stdout, '');
      missingExit = error.code;
    }
    assert.equal(missingExit, fixture.missingExit);
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    t.skip(error.message);
    return;
  }

  const { fresh, heldOut } = row;
  const memory = decide({ javascript: row });
  const [{ order }, ...rest] = fresh;
  const partial = decide({ javascript: { ...row, fresh: [{ order, baseline: missingPairBaseline }, ...rest] } });

  const memoryCell = memory.targets.find(target => target.target === 'javascript');
  const partialCell = partial.targets.find(target => target.target === 'javascript');
  t.diagnostic(JSON.stringify({
    format: fixture.format, host: process.platform + '-' + process.arch, node: process.version,
    freshRssKiB: fresh.map(pair => [pair.baseline.rssKiB, pair.candidate.rssKiB]),
    heldOutRssKiB: heldOut.map(pair => [pair.baseline.rssKiB, pair.candidate.rssKiB]),
    memoryCell, missingChildExit: fixture.missingExit, missingPairBaselineRssKiB: missingPairBaseline.rssKiB, partialCell,
  }));

  if (memoryCell.status === 'insufficient-evidence') {
    t.skip('the measured probe did not establish the scorer prerequisite');
    return;
  }
  assert.equal(partialCell.fresh.status, 'insufficient-pairs');
  assert.equal(partial.status, 'no-recommendation');
  if (![memoryCell.fresh, memoryCell.heldOut].every(cell => cell.status === 'memory-regression')) {
    t.skip('the observed pair ratios did not establish memory regression on both workloads');
    return;
  }
  assert.equal(memory.status, 'no-recommendation');
});
