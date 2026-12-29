import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPilot } from '../scripts/portable-setup/pilot-intake.mjs';

const linux = 'x86_64-unknown-linux-gnu';
const windows = 'x86_64-pc-windows-msvc';
const hosts = [linux, windows].map((target, i) => ({
  target, id: String(i + 1).repeat(32), participant: String(i + 3).repeat(32), clean: true,
}));
const review = { format: 'zryna.beta-pilot-review.v1', reviewer: '0'.repeat(32),
  source: ['a'.repeat(40), 'b'.repeat(40)],
  targets: { [linux]: ['1'.repeat(64), '2'.repeat(64)], [windows]: ['3'.repeat(64), '4'.repeat(64)] }, hosts };
const rows = () => Object.fromEntries(Object.entries({ install: '0.2.3', cliJs: 42, cliWasm: 42,
  scalarJs: 9, scalarWasm: 26, m2Js: 10, m2Wasm: -6, editorChecks: true }).map(([name, value]) =>
  [name, { status: 'pass', value }]));
function report({ id, participant, target }) {
  const [archive, setup] = review.targets[target];
  return { format: 'zryna.beta-pilot-report.v1', host: id, participant, target, source: review.source,
    archive: [archive, archive], setup: [setup, setup], rows: rows() };
}

test('synthetic fixed workflows cover both enrolled clean targets and retain missing coverage', () => {
  assert.deepEqual(inspectPilot(review, []).missingClean, [linux, windows]);
  assert.deepEqual(inspectPilot(review, [report(hosts[0])]).missingClean, [windows]);
  const both = inspectPilot(review, hosts.map(report));
  assert.equal(both.scope, 'local-review-only');
  assert.deepEqual(both.missingClean, []);
});

test('rejects self, duplicate, wrong candidate, false passing result and private text', () => {
  const valid = report(hosts[0]);
  const impostor = { ...valid, participant: review.reviewer };
  const stale = { ...valid, archive: review.targets[windows] };
  const wrong = { ...valid, rows: { ...rows(), cliJs: { status: 'pass', value: 41 } } };
  const privateText = { ...valid, notes: '/private/secret' };
  const output = inspectPilot(review, [impostor, stale, wrong, privateText, valid, valid]);
  assert.deepEqual(output.results.map(row => row.status), [
    'self-report', 'other-candidate', 'invalid-report', 'invalid-report', 'duplicate-host', 'duplicate-host',
  ]);
  assert.deepEqual(output.missingClean, [linux, windows]);
  assert(!JSON.stringify(output).includes('/private/secret'));
});

test('retains a blocked handoff and rejects downstream claims after that mismatch', () => {
  const stale = report(hosts[1]);
  stale.setup[1] = null;
  assert.equal(inspectPilot(review, [stale]).results[0].status, 'workflow-after-handoff-mismatch');
  const blocked = Object.fromEntries(Object.keys(rows()).map(key => [key, { status: 'not run' }]));
  blocked.install = { status: 'blocked', code: null, exit: null, issue: 1 };
  const result = inspectPilot(review, [{ ...stale, rows: blocked }]);
  assert.equal(result.results[0].status, 'handoff-blocked');
  assert.deepEqual(result.missingClean, [linux, windows]);
});

test('contradictory reports for an enrolled host withhold clean coverage', () => {
  const wrongHandoff = report(hosts[0]);
  wrongHandoff.setup[1] = null;
  const noInstall = report(hosts[0]);
  noInstall.rows.install = { status: 'not run' };
  for (const [conflict, status] of [
    [wrongHandoff, 'workflow-after-handoff-mismatch'],
    [noInstall, 'workflow-before-install'],
  ]) {
    const result = inspectPilot(review, [...hosts.map(report), conflict]);
    assert.deepEqual(result.results.map(row => row.status), ['duplicate-host', 'fixed-workflows-reported', status]);
    assert.deepEqual(result.missingClean, [linux]);
  }
});
