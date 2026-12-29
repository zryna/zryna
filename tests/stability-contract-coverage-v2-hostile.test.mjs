// Mutate declarations only. Receipts and ignored totals are checked separately.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bytes, pristine, rejects, row } from './stability-contract-coverage-support.mjs';
import { parseDeclaredCoverage, validateDeclaredCoverage } from '../scripts/stability-gates/contract-coverage.mjs';

const namedTests = doc => row(doc, 'm7-bounded-generics-candidate').existing_proof_owners[0].required_named_tests;

test('m4-mode-coverage-is-exact', () => {
  const modes = pristine().rows.filter(item => item.id.startsWith('m4-'));
  const advertised = modes.flatMap(item => item.advertised_surface);
  const support = JSON.parse(bytes('apps/zryna/src/m4_support.json'));
  const expected = support.rows.map(({ id, mode, host, selector }) => ({ id, mode, host, selector }));
  const byId = (left, right) => left.id.localeCompare(right.id, 'en');
  assert.equal(advertised.length, 12);
  assert.deepEqual(advertised.sort(byId), expected.sort(byId));
  const { rows } = JSON.parse(bytes('tests/m4-conformance-v1.json'));
  const gates = new Map(rows.map(r => [r.id, r.requiredGates]));
  for (const mode of modes) {
    const [owner] = mode.existing_proof_owners;
    const ids = mode.advertised_surface.map(item => item.id);
    assert.deepEqual(owner.row_ids, ids);
    const required = ids.flatMap(id => gates.get(id));
    assert.deepEqual(owner.required_gates, [...new Set(required)].sort(), mode.id);
    for (const key of ['row_ids', 'case_ids', 'gate_ids', 'required_gates']) {
      rejects(doc => { row(doc, mode.id).existing_proof_owners[0][key].pop(); });
    }
    rejects(doc => { row(doc, mode.id).evidence_state = 'passed-after-repin'; });
  }
  const clock = 'm4-server-clock';
  rejects(doc => { delete row(doc, clock).advertised_surface[0].mode; });
  rejects(doc => { row(doc, clock).advertised_surface[1].mode = 'checkout-run'; });
});
test('conditional-m6-stays-conditional', () => {
  const id = 'reviewed-source-playground';
  assert(row(pristine(), id).planning_status.startsWith('conditional advertised support:'));
  rejects(doc => { row(doc, id).planning_status = 'toolkit published'; });
  rejects(doc => { row(doc, id).evidence_state = 'passed'; });
  rejects(doc => { row(doc, id).existing_proof_owners = row(doc, 'lsp-diagnostics-definition').existing_proof_owners; });
  rejects(doc => { row(doc, id).explicit_exclusions = ['none']; });
  rejects(doc => { doc.publication = { finalRecord: 'fabricated' }; });
});
test('historical-and-candidate-receipts-distinct', () => {
  for (const key of ['candidateRevision', 'mergedRevision']) {
    rejects(doc => { doc.sourceSnapshot[key] = 'a'.repeat(40); });
  }
  rejects(doc => { doc.sourceSnapshot.role = 'authenticated-tested-merge'; });
  for (const role of ['old-tag', 'ancestor', 'equal-tree', 'pull-request-head', 'tested-merge']) {
    rejects(doc => { doc.receipts = [{ role, source: 'a'.repeat(40), host: 'linux' }]; });
  }
  assert.equal(validateDeclaredCoverage(pristine()).sourceAuthenticated, false);
});
test('required-ignored-owner-is-not-skipped-proof', () => {
  const windows = doc => namedTests(doc).find(test => test.id === 'shared-abi-ignored').tests.windows;
  assert.equal(windows(pristine()).length, 3);
  rejects(doc => { windows(doc).pop(); });
  rejects(doc => { windows(doc)[0] = 'unknown_ignored_name'; });
  rejects(doc => { windows(doc)[1] = windows(doc)[0]; });
  rejects(doc => { doc.proofAccounting = 'allow-all-ignored'; });
  rejects(doc => { doc.rawDefaultCounts = { passed: 1, ignored: 0 }; });
  rejects(doc => { doc.requiredProofs = [{ name: 'fixture', passed: 0, ignored: 1 }]; });
  assert.equal(validateDeclaredCoverage(pristine()).requiredProofAccounting, 'deferred-separate-slice');
});
test('proof-logs-are-complete-and-bound', () => {
  const command = doc => namedTests(doc)[0];
  rejects(doc => { command(doc).args.push('--list'); });
  rejects(doc => { command(doc).platforms = ['windows']; });
  rejects(doc => { command(doc).tests.linux = []; });
  rejects(doc => { command(doc).tests.linux.reverse(); });
  rejects(doc => { doc.receipt = { gates: [], passed: 999, source: 'a'.repeat(40), host: 'wrong' }; });
  rejects(doc => { doc.logs = [{ sha256: '0'.repeat(64), stdout: 'test result: ok. 1 passed;' }]; });
});
test('thresholds-cannot-self-learn', () => {
  assert.equal(validateDeclaredCoverage(pristine()).thresholdApproval, null);
  for (const value of [0, 1, { wallMs: 1 }, NaN, Infinity]) {
    rejects(doc => { doc.thresholds = value; });
  }
  rejects(doc => { doc.measurements = { samples: [1], approveOwnCeiling: true }; });
  rejects(doc => { doc.historyPreserved.thresholds = 'approved'; });
});
test('resource-policy-is-not-refilled', () => {
  rejects(doc => { doc.budgets = { fuel: 999999999, childSeconds: 999 }; });
  rejects(doc => { row(doc, 'm4-command-checkout').runtimeFuel = 999999999; });
  rejects(doc => { doc.traps = { SIGILL: 'source-bounds' }; });
  rejects(doc => { doc.unknown = 'x'.repeat(256 * 1024 + 1); });
  assert.throws(() => parseDeclaredCoverage(Buffer.from([255])));
});
test('completion-does-not-follow-unit-success', () => {
  const assessment = validateDeclaredCoverage(pristine());
  assert(Object.isFrozen(assessment)); assert.equal(assessment.proofQualified, false);
  assert.equal(assessment.closureStatus, 'blocked');
  rejects(doc => { doc.closureStatus = 'complete'; });
  rejects(doc => { doc.migrationStatus = '1.0-public-support'; });
  rejects(doc => { doc.remainingDependencies = []; });
  rejects(doc => { doc.remainingDependencies[0] = 'all unit tests passed; no obligations remain'; });
  rejects(doc => { doc.rows[0].evidence_state = 'passed'; });
  rejects(doc => { doc.releaseAuthorized = true; });
});
