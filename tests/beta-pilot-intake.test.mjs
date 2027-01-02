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

test('malformed workflows from the exact enrolled host and candidate withhold clean coverage', () => {
  const malformed = [
    ['wrong passing value', item => { item.rows.cliJs.value = 41; }],
    ['extra row field', item => { item.rows.cliJs.notes = '/private/row-note'; }],
    ['missing workflow', item => { delete item.rows.editorChecks; }],
    ['non-object workflow', item => { item.rows.cliJs = 42; }],
    ['non-object workflow table', item => { item.rows = '/private/row-table'; }],
  ];
  for (const [label, change] of malformed) {
    for (const [index, host] of hosts.entries()) {
      const valid = hosts.map(report);
      const conflict = report(host);
      change(conflict);
      for (const reports of [[...valid, conflict], [conflict, ...valid]]) {
        const context = `${label}: ${host.target}, conflict at index ${reports.indexOf(conflict)}`;
        const output = inspectPilot(review, reports);
        const invalidIndex = reports.indexOf(conflict);
        const duplicateIndex = reports.indexOf(valid[index]);
        const otherIndex = reports.indexOf(valid[1 - index]);
        assert.deepEqual(output.results[invalidIndex], {
          report: invalidIndex + 1, status: 'invalid-report',
        }, context);
        assert.deepEqual(output.results[duplicateIndex], {
          report: duplicateIndex + 1, status: 'duplicate-host',
        }, context);
        assert.equal(output.results[otherIndex].status, 'fixed-workflows-reported', context);
        assert.deepEqual(output.missingClean, [host.target], context);
        assert(!JSON.stringify(output).includes('/private/'), context);
      }
    }
  }
});

test('malformed unrelated reports remain invalid without voiding enrolled host coverage', () => {
  const unrelated = [
    ['unknown host', item => { item.host = 'f'.repeat(32); }],
    ['wrong participant', item => { item.participant = hosts[1].participant; }],
    ['wrong target', item => { item.target = windows; }],
    ['reviewer', item => { item.participant = review.reviewer; }],
    ['wrong expected archive', item => { item.archive[0] = review.targets[windows][0]; }],
    ['wrong expected setup', item => { item.setup[0] = review.targets[windows][1]; }],
    ['unexpected top-level field', item => { item.notes = '/private/report-note'; }],
  ];
  for (const [label, change] of unrelated) {
    const invalid = report(hosts[0]);
    invalid.rows.cliJs.value = 41;
    change(invalid);
    const output = inspectPilot(review, [invalid, ...hosts.map(report)]);
    assert.deepEqual(output.results[0], { report: 1, status: 'invalid-report' }, label);
    assert.deepEqual(output.results.slice(1).map(row => row.status), [
      'fixed-workflows-reported', 'fixed-workflows-reported',
    ], label);
    assert.deepEqual(output.missingClean, [], label);
    assert(!JSON.stringify(output).includes('/private/'), label);
  }
});

function blockedHandoff(host) {
  const item = report(host);
  for (const key of Object.keys(item.rows)) item.rows[key] = { status: 'not run' };
  item.rows.install = { status: 'blocked', code: null, exit: null, issue: 424 };
  return item;
}

test('missing expected digests retain blocked findings without identifying a candidate', () => {
  for (const host of hosts) {
    for (const missing of [['archive'], ['setup'], ['archive', 'setup']]) {
      const item = blockedHandoff(host);
      for (const key of missing) item[key] = [null, null];
      const only = inspectPilot(review, [item]);
      assert.deepEqual(only.missingClean, [linux, windows]);
      const [result] = only.results;
      assert.equal(result.status, 'handoff-blocked');
      assert.deepEqual(result.missingExpected, missing);
      assert.equal(result.target, host.target);
      assert(!Object.hasOwn(result, 'clean'));
      assert.deepEqual(result.followUp[0], { name: 'install', ...item.rows.install });
      for (const group of [[item, ...hosts.map(report)], [...hosts.map(report), item]]) {
        const output = inspectPilot(review, group);
        assert.deepEqual(output.missingClean, []);
        assert.equal(output.results.filter(row => row.status === 'fixed-workflows-reported').length, 2);
        assert.equal(output.results[group.indexOf(item)].status, 'handoff-blocked');
      }
    }
  }
});

test('incomplete handoffs still reject unrelated reports, workflow claims and private fields', () => {
  for (const host of hosts) {
    const item = blockedHandoff(host);
    item.archive[0] = null;
    const different = 'e'.repeat(64);
    const invalid = { ...item.rows.install, notes: 'private finding' };
    const cases = [
      [{ setup: [different, null] }, 'other-candidate'],
      [{ setup: [null, null], archive: [different, null] }, 'other-candidate'],
      [{ participant: review.reviewer }, 'self-report'],
      [{ host: 'f'.repeat(32) }, 'unmatched-enrollment'],
      [{ rows: rows() }, 'workflow-after-handoff-mismatch'],
      [{ rows: { ...item.rows, cliJs: rows().cliJs } }, 'workflow-after-handoff-mismatch'],
      [{ rows: { ...item.rows, cliWasm: { ...item.rows.install, status: 'fail' } } }, 'workflow-after-handoff-mismatch'],
      [{ rows: { ...item.rows, install: invalid } }, 'invalid-report'],
    ];
    for (const [changes, status] of cases) {
      const output = inspectPilot(review, [{ ...item, ...changes }, ...hosts.map(report)]);
      assert.deepEqual(output.results[0], { report: 1, status });
      assert.deepEqual(output.missingClean, []);
    }
  }
});

test('preserves native process exit values on failure and keeps platform limits', () => {
  for (const host of hosts) {
    const windowsHost = host.target === windows;
    for (const status of ['fail', 'blocked']) {
      for (const exit of [null, 0, 255, 256, -1, -1073741819, 3221225477, -2147483648, 4294967295,
        -2147483649, 4294967296, 0.5, '1', false]) {
        const item = report(host);
        item.rows.cliJs = { status, exit, code: null, issue: 424 };
        const output = inspectPilot(review, [item]);
        assert.deepEqual(output.missingClean, [linux, windows]);
        const [result] = output.results;
        if ([null, 0, 255].includes(exit) ||
            (windowsHost && [256, -1, -1073741819, 3221225477, -2147483648, 4294967295].includes(exit))) {
          assert.equal(result.status, 'follow-up-needed');
          assert.deepEqual(result.followUp, [{ name: 'cliJs', ...item.rows.cliJs }]);
        } else {
          assert.deepEqual(result, { report: 1, status: 'invalid-report' });
        }
      }
    }
  }
});
