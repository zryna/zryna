import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { gather } from '../scripts/dev/evaluation-attempt.mjs';
import {
  applyProposal, concurrentChange, inputRevision, loadSuite, program, proposalInput, snapshot,
} from '../scripts/dev/evaluation-project.mjs';
import { agrees, distribution, rescoreReport, resultFormat, summarize } from '../scripts/dev/evaluation-summary.mjs';
import { diagnosisMatches, runResult, score } from '../scripts/dev/evaluation-verify.mjs';
import { git } from '../scripts/structure/repository.mjs';

const suite = loadSuite();
const select = id => suite.tasks.find(task => task.id === id);

function fixture(t, task) {
  const root = mkdtempSync(join(tmpdir(), 'zryna-evaluation-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, program), { recursive: true });
  writeFileSync(join(root, 'zryna.workspace.json'), JSON.stringify({ version: 1, members: [
    { id: 'fixture', root: 'crates/fixture', dependencies: [] },
  ] }));
  for (const [file, bytes] of Object.entries(task.sources)) {
    writeFileSync(join(root, program, file), bytes);
  }
  git(root, ['init', '--quiet']);
  git(root, ['add', '--', program]);
  const input = proposalInput(task);
  return { root, input, files: () => snapshot(root, input.files) };
}

test('frozen suite separates held-out scoring from fixed proposal inputs', () => {
  assert.equal(suite.contextTokens, 1024);
  assert.equal(suite.attemptsPerArm, 2);
  assert.deepEqual(suite.tasks.filter(task => task.group === 'held-out').map(task => task.kind),
    ['edit', 'new-program', 'diagnosis', 'cross-file']);
  for (const task of suite.tasks) {
    const input = proposalInput(task);
    for (const field of ['values', 'preserve', 'diagnostic', 'concurrentFirst', 'interruptFirst']) {
      assert(!Object.hasOwn(input, field), field);
    }
    assert(task.values.length >= 2);
  }
});

test('stale or unknown patch targets leave every fixture file byte-for-byte intact', t => {
  const { root, input, files } = fixture(t, select('held-out-cross-file'));
  const initial = inputRevision(files());
  concurrentChange(root, 'math.zry');
  const current = files();
  assert.notEqual(inputRevision(current), initial);
  assert.equal(applyProposal(root, input, { file: 'math.zry', revision: initial }), 'stale-proposal');
  assert.deepEqual(files(), current);
  assert.equal(applyProposal(root, input, { file: '../outside.zry', revision: inputRevision(current) }),
    'unapproved-proposal');
  assert.deepEqual(files(), current);
  assert.equal(applyProposal(root, input, { file: 'math.zry', revision: inputRevision(current) }), 'applied');
  assert.match(files()['main.zry'], /return active\(value\) \+ 3/);
  assert.match(files()['math.zry'], /return value \* 3/);
  assert.match(files()['math.zry'], /Concurrent checkout edit/);
});

test('new program accepts an absent entry and rejects replacing it on retry', t => {
  const { root, input, files } = fixture(t, select('held-out-new'));
  const file = 'main.zry';
  const before = files();
  assert.equal(before['result.zry'], null);
  assert.equal(applyProposal(root, input, { file, revision: inputRevision(before) }), 'applied');
  const after = files();
  assert.equal(after[file], before[file]);
  assert.match(after['result.zry'], /from "\.\/main\.zry"/);
  assert.equal(applyProposal(root, input, { file, revision: inputRevision(after) }), 'edit-precondition');
  assert.deepEqual(files(), after);
});

test('local worker interruption withholds a real proposal and preserves source', async t => {
  const { root, input, files } = fixture(t, select('held-out-new'));
  const before = files();
  const request = { root, task: input, mode: 'lexical', tokens: suite.contextTokens, attempt: 1, rejected: [] };
  const interrupted = await gather(request, { interrupt: true });
  assert.equal(interrupted.failure, 'interrupted');
  assert.equal(interrupted.proposal, null);
  assert(interrupted.context.bytes > 0);
  assert.deepEqual(files(), before);
  const recovered = await gather({ ...request, attempt: 2 });
  assert.equal(recovered.failure, null);
  assert.equal(recovered.proposal.file, 'main.zry');
  assert.equal(recovered.proposal.revision, inputRevision(before));
  assert.equal(recovered.context.sha256, interrupted.context.sha256);
  assert.deepEqual(files(), before);
});

test('report retains failed attempts and missing metrics in paired denominators', () => {
  assert.deepEqual(distribution([4, 2, null, 9, undefined, 3]), { samples: 4, missing: 2, p50: 3, p95: 9 });
  assert.deepEqual(distribution([null]), { samples: 0, missing: 1, p50: null, p95: null });
  const arms = [
    { group: 'control', mode: 'lexical', cleanAgreement: false, attempts: [] },
    { group: 'held-out', mode: 'lexical', cleanAgreement: true, attempts: [
      { outcome: 'incorrect-result', elapsedMs: 2, context: null },
      { outcome: 'correct', elapsedMs: 3, context: { bytes: 5 } },
    ] },
    { group: 'held-out', mode: 'lexical', cleanAgreement: null, attempts: [
      { outcome: 'interrupted', elapsedMs: 1, context: null },
    ] },
  ];
  const { lexical } = summarize(arms);
  assert.equal(lexical.tasks, 2);
  assert.equal(lexical.firstPassCorrect, 0);
  assert.equal(lexical.finalCorrect, 1);
  assert.deepEqual(lexical.clean, { agree: 1, disagree: 0, missing: 1 });
  assert.deepEqual(lexical.failures, { 'incorrect-result': 1, interrupted: 1 });
  assert.equal(lexical.contextBytes.missing, 2);
  assert.equal(lexical.attemptMs.samples, 3);
});

const goodMeasurement = { exit: 0, processFailure: null, diagnostics: [], elapsedMs: 2 };
const timeoutMeasurement = { exit: null, processFailure: 'ETIMEDOUT', diagnostics: [], elapsedMs: 45001 };
const rejectedMeasurement = { exit: 3, processFailure: null, diagnostics: ['ZRYNA-M2012'], elapsedMs: 4 };
const goodBuild = { bind: { manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64) },
  measurement: goodMeasurement };

test('clean build disagreement requires two successful verified outputs', () => {
  assert.equal(agrees(goodBuild, structuredClone(goodBuild)), true);
  for (const name of ['artifactSha256', 'manifestSha256']) {
    assert.equal(agrees(goodBuild, { ...goodBuild, bind: { ...goodBuild.bind, [name]: 'c'.repeat(64) } }), false);
  }
  for (const failed of [
    { measurement: timeoutMeasurement, bind: null },
    { measurement: rejectedMeasurement, bind: goodBuild.bind },
    { measurement: goodMeasurement, bind: null, evidenceFailure: 'unreadable-output' },
    { measurement: goodMeasurement, bind: { ...goodBuild.bind, artifactSha256: 'invalid' } },
    undefined,
  ]) {
    assert.equal(agrees(goodBuild, failed), null);
    assert.equal(agrees(failed, goodBuild), null);
  }
});

test('rescoring preserves old failures, timings and attempts while reclassifying missing builds', () => {
  const sourceSha256 = 'f'.repeat(64);
  const report = {
    format: 'zryna.checkout-evaluation-result.v1', status: 'complete',
    suite: { format: suite.format, sha256: suite.fixtureDigest },
    summary: { lexical: { clean: { disagree: 1 } } },
    arms: [
      { task: 'test', mode: 'lexical', group: 'held-out', cleanAgreement: false,
        builds: { candidate: goodBuild, clean: { measurement: timeoutMeasurement, bind: null } },
        attempts: [
          { number: 1, outcome: 'verification-failed', elapsedMs: 45008,
            verification: [{ export: 'score', input: 0, result: null, measurement: timeoutMeasurement }] },
          { number: 2, outcome: 'correct', elapsedMs: 5,
            verification: [{ export: 'score', input: 0, result: 0, measurement: goodMeasurement }] },
        ] },
      { task: 'control', mode: 'semantic', group: 'control', cleanAgreement: false,
        builds: { candidate: { measurement: rejectedMeasurement, bind: null }, clean: goodBuild },
        attempts: [{ number: 1, outcome: 'correct', elapsedMs: 8 }] },
    ],
  };
  const before = structuredClone(report);
  const rescored = rescoreReport(report, sourceSha256);
  assert.deepEqual(report, before);
  assert.equal(rescored.format, resultFormat);
  assert.deepEqual(rescored.rescoredFrom, { format: report.format, sha256: sourceSha256 });
  assert.deepEqual(rescored.arms, report.arms.map(arm => ({ ...arm, cleanAgreement: null })));
  assert.deepEqual(rescored.summary.lexical.clean, { agree: 0, disagree: 0, missing: 1 });
  assert.equal(rescored.summary.lexical.attempts, 2);
  assert.equal(rescored.summary.lexical.finalCorrect, 1);
  assert.equal(rescored.summary.lexical.attemptMs.p95, 45008);
  assert.deepEqual(rescored.compilerFailures.map(({ task, stage, reason, measurement }) => ({
    task, stage, reason, measurement,
  })), [
    { task: 'test', stage: 'run', reason: 'timeout', measurement: timeoutMeasurement },
    { task: 'test', stage: 'clean-build', reason: 'timeout', measurement: timeoutMeasurement },
    { task: 'control', stage: 'candidate-build', reason: 'compiler-rejected', measurement: rejectedMeasurement },
  ]);
  assert.throws(() => rescoreReport(rescored, sourceSha256), /version 1/);
});

test('the expected diagnosis can accompany other compiler diagnostics', () => {
  const response = { ok: false, manifest: null };
  const measurement = { ...rejectedMeasurement, diagnostics: ['ZRYNA-M2009', 'ZRYNA-M2012'] };
  assert(diagnosisMatches(response, measurement, 'ZRYNA-M2012'));
  assert(!diagnosisMatches(response, measurement, 'ZRYNA-M2013'));
  assert(!diagnosisMatches(response, { ...measurement, exit: 0 }, 'ZRYNA-M2012'));
  assert(!diagnosisMatches(response, { ...measurement, processFailure: 'ETIMEDOUT' }, 'ZRYNA-M2012'));
  assert(!diagnosisMatches({ ...response, manifest: 'partial.json' }, measurement, 'ZRYNA-M2012'));
});

test('a process timeout cannot provide a successful typed result', () => {
  const response = value => ({ ok: true,
    results: [{ target: 'javascript', outcome: { kind: 'returned', value: { type: 'i32', value } } }],
  });
  assert.equal(runResult(response(-2147483648), goodMeasurement), -2147483648);
  assert.equal(runResult(response(2147483648), goodMeasurement), null);
  assert.equal(runResult(response(7), { ...goodMeasurement, processFailure: 'ETIMEDOUT' }), null);
});

test('malformed compiler run replies remain verification failures and later cases still run', t => {
  const task = { output: 'main.zry', sources: {}, values: [[0, 7], [1, 7], [2, 7], [3, 7]] };
  const { root } = fixture(t, task);
  const outcome = { target: 'javascript',
    outcome: { kind: 'returned', value: { type: 'i32', value: 7 } } };
  const replies = [
    { ok: true },
    { ok: true, results: [null] },
    { ok: true, results: [{ ...outcome, outcome: { kind: 'returned', value: { type: 'i32' } } }] },
    { ok: true, results: [outcome] },
  ];
  writeFileSync(join(root, 'run'), [
    'const replies = ' + JSON.stringify(replies) + ';',
    'const input = Number(process.argv.at(-1).split(":").at(-1));',
    'process.stdout.write(JSON.stringify(replies[input]));',
  ].join('\n'));
  const result = score(process.execPath, root, task, 1);
  assert.equal(result.correct, false);
  assert.equal(result.failure, 'verification-failed');
  assert.deepEqual(result.results.map(row => row.result), [null, null, null, 7]);
});

test('a successful compiler response observed after its deadline cannot be scored', t => {
  const task = { output: 'main.zry', sources: {}, values: [[0, 7]] };
  const { root } = fixture(t, task);
  const output = { ok: true,
    results: [{ target: 'javascript', outcome: { kind: 'returned', value: { type: 'i32', value: 7 } } }],
  };
  writeFileSync(join(root, 'run'), 'process.stdout.write(' + JSON.stringify(JSON.stringify(output)) + ');');
  let reads = 0;
  t.mock.method(performance, 'now', () => reads++ === 0 ? 0 : 45_001);
  const scored = score(process.execPath, root, task, 1);
  assert.equal(scored.correct, false);
  assert.equal(scored.failure, 'verification-failed');
  assert.equal(scored.results[0].measurement.exit, 0);
  assert.equal(scored.results[0].measurement.processFailure, 'ETIMEDOUT');
  assert.equal(scored.results[0].result, null);
});
