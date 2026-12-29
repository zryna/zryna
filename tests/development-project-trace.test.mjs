import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { changes } from '../scripts/dev/project-sample.mjs';
import { projectBuildEvidence } from '../scripts/dev/project-build-evidence.mjs';
import { verify } from '../scripts/dev/project-check.mjs';
import { projectTrace } from '../scripts/dev/project-trace.mjs';
import { digest } from '../scripts/dev/workspace.mjs';

const tools = { checkout: 'example' };
const examples = {
  subtract: [[[2, 4], 2], [[5, 2], -3], [[0, 0], 0], [[1, -2147483648], 2147483647]],
  positive: [[[2, 4], 2], [[5, 2], 0], [[0, 0], 0], [[1, -2147483648], 0], [[-1, 2147483647], -2147483648]],
};

test('the fixed project pair keeps rejected attempts and missing clean comparisons', async () => {
  for (const mode of ['verified', 'missing', 'interrupted']) {
    const stop = new AbortController();
    const log = [];
    const workspace = {
      current: { files: {} },
      plan(goal, proposals) {
        log.push(goal);
        return { tools, goal, proposals, generated: [], maximumMs: 240_000,
          task: { examples: examples[goal].map(([args, expected]) => ({ args, expected })) } };
      },
      async apply(plan, options) {
        assert(options.captureBuild);
        const history = [];
        if (plan.goal === 'subtract') {
          assert.equal(plan.proposals[0].text, changes.reverse);
          history.push({ attempt: 1, result: { correct: false, reason: 'incorrect-result' } });
          if (mode === 'interrupted') {
            stop.abort();
            return { history, status: 'interrupted' };
          }
        }
        const source = plan.proposals.at(-1).text;
        this.current = { files: { 'main.zry': source } };
        history.push({ attempt: history.length + 1, result: { correct: true,
          checked: plan.task.examples.length, buildEvidence: { artifactSha256: digest(source) } } });
        return { history, status: 'accepted' };
      },
    };
    const report = await projectTrace(workspace, tools, {
      signal: stop.signal,
      rebuild: async (source, rows, signal, phases) => {
        signal.throwIfAborted();
        phases.push({ phase: 'build', elapsedMs: 3 });
        log.push(source);
        return { correct: true, checked: rows.length,
          buildEvidence: mode === 'missing' ? null : { artifactSha256: digest(source) } };
      },
    });
    assert.equal(report.summary.incorrectProposalsRejected, 1);
    if (mode === 'interrupted') {
      assert.deepEqual(log, ['subtract']);
      assert.equal(report.stages[1].failure.reason, 'interrupted');
    } else {
      assert.deepEqual(log, ['subtract', 'positive', changes.subtract, changes.positive]);
      assert.equal(report.summary.attempts, 3);
      for (const stage of report.stages) {
        assert.deepEqual(stage.clean.phases, [{ phase: 'build', elapsedMs: 3 }]);
      }
      assert.equal(report.summary.cleanAgreement, mode === 'verified' ? 2 : 0);
    }
    assert.equal(report.status, { verified: 'passed', missing: 'failed', interrupted: 'interrupted' }[mode]);
  }
});

test('build receipts bind the reviewed input and actual JavaScript bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'zr-project-receipt-'));
  t.after(() => rmSync(root, { recursive: true }));
  const entry = 'tests/local-missing-addend/main.zry';
  const bundle = '.zryna/out/sample-clean.build/';
  const output = bundle + 'zryna-manifest-v2.json';
  const artifact = 'javascript/sample-clean.mjs';
  mkdirSync(join(root, bundle, 'javascript'), { recursive: true });
  writeFileSync(join(root, output), JSON.stringify({
    version: 2, entrypoint: entry, targets: ['javascript'], edges: [],
    sources: [{ id: 0, path: entry, sha256: digest(changes.subtract) }],
    artifacts: [{ target: 'javascript', path: artifact, bytes: 1, sha256: digest('x') }],
  }));
  writeFileSync(join(root, bundle, artifact), 'x');
  assert.equal(projectBuildEvidence(root, output, entry, changes.subtract).artifactSha256, digest('x'));
  assert.equal(projectBuildEvidence(root, output, entry, changes.reverse), null);
  assert.equal(projectBuildEvidence(root, '../other.json', entry, changes.subtract), null);
  writeFileSync(join(root, bundle, artifact), 'y');
  assert.equal(projectBuildEvidence(root, output, entry, changes.subtract), null);
});

test('cancelled checkout records only reached phases without paths or process output', async t => {
  const root = mkdtempSync(join(tmpdir(), 'zr-timing-'));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, 'fixture');
  writeFileSync(file, 'fixture');
  const phases = [];
  const work = verify(file, { compiler: digest('fixture') }, '', [], AbortSignal.abort(),
    { captureBuild: true, phases });
  await assert.rejects(work, error => error.phase === 'checkout' && error.reason === 'cancelled');
  assert.deepEqual(phases.map(row => row.phase), ['prepare', 'checkout', 'cleanup']);
  for (const row of phases) {
    assert.deepEqual(Object.keys(row), ['phase', 'elapsedMs']);
    assert(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0);
  }
});
