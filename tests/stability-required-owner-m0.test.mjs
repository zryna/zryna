import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAndValidateManifest } from '../scripts/run-m0-conformance.mjs';
import { MAX_LOG, sha256 } from '../scripts/stability-gates/input.mjs';
import { verifyM0Transcript } from '../scripts/stability-gates/required-owner-m0.mjs';
import { index } from './stability-required-owner-support.mjs';

const manifest = loadAndValidateManifest();
const phases = manifest.commands.map((command, index) => '[M0 ' + (index + 1) + '/' +
  manifest.commands.length + '] ' + command.id);

function footer(passed, ignored, filtered = 0) {
  return 'test result: ok. ' + passed + ' passed; 0 failed; ' + ignored +
    ' ignored; 0 measured; ' + filtered + ' filtered out; finished in 0.07s';
}

function fixture(windows = false) {
  const platform = windows ? 'windows' : 'linux';
  const host = platform + '-x86_64';
  const finish = 'M0 conformance passed on ' + platform + ': 18 commands, 13 registered proof suites.';
  const eol = windows ? '\r\n' : '\n';
  const groups = new Map();
  for (const row of index.rows.filter(row => row.hosts.includes(host))) {
    const source = row.target === 'lib'
      ? 'unittests src/lib.rs'
      : 'tests/' + row.target + '.rs';
    const stem = row.target === 'lib' ? row.package.replaceAll('-', '_') : row.target;
    const key = source + '\u0000' + stem;
    if (!groups.has(key)) groups.set(key, { source, stem, rows: [] });
    groups.get(key).rows.push(row);
  }
  function target(source, stem, id) {
    const path = 'target/debug/deps/' + stem + '-' + id.toString(16).padStart(16, '0');
    const marker = '     Running ' + source + ' (' + path + (windows ? '.exe' : '') + ')';
    return windows ? marker.replaceAll('/', '\\') : marker;
  }
  const child = 'restricted_browser::daemon::kernel::proc_scan::tests::actual_unreaped_child_remains_visible_until_wait_reaps_it';
  const report = [...groups.values()].flatMap(({ source, stem, rows }, offset) => {
    const contents = rows.map(row => 'test ' + row.fullTestName + ' ... ignored, synthetic requirement');
    if (stem === 'zryna_driver' && !windows) {
      const parentLength = contents.length + 1;
      return [target(source, stem, offset + 1), 'running ' + parentLength + ' tests',
        'running 1 test', 'test ' + child + ' ... ok', footer(1, 0, parentLength - 1),
        'test ' + child + ' ... ok', ...contents, footer(1, contents.length)];
    }
    return [target(source, stem, offset + 1), 'running ' + rows.length +
      (rows.length === 1 ? ' test' : ' tests'), ...contents, footer(0, rows.length)];
  });
  const doc = windows ? 'apps\\zryna\\src\\main.rs' : 'apps/zryna/src/main.rs';
  const source = ['$ node scripts/run-m0-conformance.mjs', ...phases.slice(0, 5),
    ...report, target('tests/worker_process.rs', 'worker_process', 900), 'frontend worker process contract passed',
    target('tests/other.rs', 'other', 901), 'running 1 test', 'test example - should panic ... ok', footer(1, 0),
    '   Doc-tests zryna', 'running 1 test', 'test ' + doc + ' - (line 42) - compile fail ... ok', footer(1, 0),
    'running 0 tests', footer(0, 0), 'all doctests ran in 0.20s; merged doctests compilation took 0.11s',
    ...phases.slice(5), finish, ''];
  return { host, finish, output: source.join(eol) };
}

function replay(output, host = 'linux-x86_64') {
  const bytes = Buffer.isBuffer(output) ? output : Buffer.from(output);
  return verifyM0Transcript(bytes, { host, expectedSha256: sha256(bytes) });
}

test('full M0 LF and Windows CRLF transcripts retain all default ignored obligations', () => {
  for (const windows of [false, true]) {
    const { output, host } = fixture(windows);
    const result = replay(output, host);
    const ids = index.rows.filter(row => row.hosts.includes(host)).map(row => row.id).sort();
    assert.deepEqual(result.defaultIgnoredIds, ids);
    assert.equal(result.rustIgnored, windows ? 27 : 28);
    assert.equal(result.rustPassed, windows ? 2 : 3);
    assert.equal(result.nestedRustExecutions, Number(!windows));
    assert.equal(result.rawIgnoredSubtracted, 0);
    assert.equal(result.stages, 18);
    assert.equal(result.docTargets, 1);
    assert.equal(result.closureStatus, 'blocked');
    assert.equal(result.proofQualified, false);
    assert.equal(result.hostAuthenticated, false);
    assert.equal(result.sourceAuthenticated, false);
    assert.deepEqual(result.transcript, { bytes: Buffer.byteLength(output), sha256: sha256(output) });
  }
});

test('M0 transcript input requires correct retained bytes, host, size and unambiguous UTF-8', () => {
  const { output, host } = fixture();
  assert.throws(() => verifyM0Transcript(Buffer.from(output), { host, expectedSha256: 'a'.repeat(64) }), /digest mismatch/u);
  assert.throws(() => replay(Buffer.alloc(MAX_LOG + 1)), /bounded original/u);
  assert.throws(() => replay(Buffer.from([0xff])), /encoded data/u);
  assert.throws(() => replay('\n'.repeat(65_537)), /transcript line limit/u);
  assert.throws(() => replay(output, 'macos-x86_64'), /supported transcript host/u);
  assert.throws(() => replay(output, 'windows-x86_64'), /host banner/u);
  for (const bad of ['\r', '\0', '\u001b[32m']) {
    assert.throws(() => replay(output.replace('cargo-fetch', bad + 'cargo-fetch')), /unambiguous/u);
  }
});

test('M0 transcripts reject missing, reordered, hidden or repeated phases and incomplete completion', () => {
  const { output, finish } = fixture();
  for (const changed of [
    output.replace(phases[0] + '\n', ''),
    output.replace(phases[1] + '\n' + phases[2], phases[2] + '\n' + phases[1]),
    output.replace(phases[2], phases[2] + '\n' + phases[2]),
    output.replace(phases[3], ' ' + phases[3]),
    output.replace(finish, 'test result: FAILED.'),
    output.replace(finish, finish + '\n' + finish),
    output + 'extra line\n',
  ]) assert.throws(() => replay(changed), /phase|completion|banner/u);
});

test('M0 transcript rejects missing, duplicate, crossed or foreign ignored target identities', () => {
  const { output } = fixture();
  const cli = /     Running tests\/cli\.rs \([^\n]+\)\n[^]*?(?=     Running )/u.exec(output)[0];
  assert.throws(() => replay(output.replace(cli, '')), /missing required Cargo target/u);
  assert.throws(() => replay(output.replace(cli, cli + cli)), /duplicate Cargo target/u);
  assert.throws(() => replay(output.replace(cli, cli + cli.replace('-0000000000000001)', '-ffffffffffffffff)'))),
    /ambiguous required Cargo target/u);
  assert.throws(() => replay(output.replace(cli, cli.replace('tests/cli.rs', 'tests/wrong.rs'))), /target source differs/u);
  assert.throws(() => replay(output.replace(cli, cli.replace('deps/cli-', 'deps/wrong-'))), /outside its declared target/u);
  assert.throws(() => replay(output.replace('browser_component_pinned_real_browser_and_node_agree', 'unrelated_but_ignored')),
    /exact default ignored/u);
  const extra = 'test wrong_extra ... ignored, synthetic requirement';
  const mutated = cli.replace('running 1 test', 'running 2 tests').replace(footer(0, 1), extra + '\n' + footer(0, 2));
  assert.throws(() => replay(output.replace(cli, mutated)), /exact default ignored/u);
});

test('M0 transcript rejects incomplete, filtered, spliced and substituted Rust accounting', () => {
  const { output } = fixture();
  assert.throws(() => replay(output.replace(footer(0, 1) + '\n', '')), /missing actual target block/u);
  assert.throws(() => replay(output.replace(footer(0, 1), footer(0, 1, 1))), /unfiltered/u);
  assert.throws(() => replay(output.replace('test example - should panic ... ok', ' test example - should panic ... ok')),
    /indented Rust accounting/u);
  assert.throws(() => replay(output.replace('running 1 test\ntest example', 'running 1 test\nrunning 1 test\ntest example')),
    /unexpected nested Rust/u);
  assert.throws(() => replay(output.replace('restricted_browser::', 'other::')), /exact nested Linux/u);
  assert.throws(() => replay(output.replace('frontend worker process contract passed', 'incomplete worker process output')),
    /exact non-libtest worker/u);
  const doc = output.replace('(line 42) - compile fail ... ok', '(line 42) - compile fail ... ignored')
    .replace(footer(1, 0) + '\nrunning 0 tests', footer(0, 1) + '\nrunning 0 tests');
  assert.throws(() => replay(doc), /unexpected ignored doc test/u);
});

test('M0 transcript keeps concurrent parent rows around the selected Linux child', () => {
  const { output } = fixture();
  const lines = output.split('\n');
  const child = lines.findIndex(line => line.startsWith('test restricted_browser::daemon::kernel::proc_scan::'));
  assert.equal(lines[child - 1], 'running 1 test');
  assert.equal(lines[child + 2], lines[child]);
  const sibling = lines[child + 3];
  assert.match(sibling, / \.\.\. ignored,/u);
  const expected = replay(output);
  for (const position of [child, child + 1]) {
    const moved = [...lines];
    moved.splice(child + 3, 1);
    moved.splice(position, 0, sibling);
    const actual = replay(moved.join('\n'));
    assert.deepEqual(actual.defaultIgnoredIds, expected.defaultIgnoredIds);
    assert.equal(actual.rustPassed, expected.rustPassed);
    assert.equal(actual.nestedRustExecutions, 1);
  }
  const duplicate = [...lines];
  duplicate.splice(child + 2, 1);
  duplicate.splice(child, 0, lines[child]);
  assert.throws(() => replay(duplicate.join('\n')), /exact nested Linux/u);
  const extra = [...lines];
  extra.splice(child, 0, 'test unexpected ... ok');
  assert.throws(() => replay(extra.join('\n')), /complete named target inventory/u);
});

test('required integration targets are unambiguous in the registered workspace source', () => {
  const { members } = JSON.parse(readFileSync(new URL('../zryna.workspace.json', import.meta.url)));
  const integrations = new Map(index.rows.filter(row => row.target !== 'lib').map(row => [row.target, row.package]));
  const sourceOwners = new Map();
  const explicitTargets = new Map();
  for (const member of members) {
    const directory = new URL('../' + member.root + '/', import.meta.url);
    const cargo = new URL('Cargo.toml', directory);
    if (!existsSync(cargo)) continue;
    for (const target of integrations.keys()) {
      if (existsSync(new URL('tests/' + target + '.rs', directory)) ||
        existsSync(new URL('tests/' + target + '/main.rs', directory))) {
        const owners = sourceOwners.get(target) ?? [];
        owners.push(member.id);
        sourceOwners.set(target, owners);
      }
    }
    const sections = readFileSync(cargo, 'utf8').split(/^\[\[test\]\][ \t]*$/gmu).slice(1);
    for (const section of sections) {
      const target = section.split(/^\[/mu)[0];
      const name = /^name\s*=\s*"([^"]+)"/mu.exec(target)?.[1];
      if (!integrations.has(name)) continue;
      assert.equal(member.id, integrations.get(name), 'declared integration target is owned by its required package');
      assert.match(target, new RegExp('^path\\s*=\\s*"tests/' + name + '\\.rs"', 'mu'));
      assert(!explicitTargets.has(name), 'unique explicit Cargo declaration');
      explicitTargets.set(name, member.id);
    }
  }
  for (const [target, owner] of integrations) assert.deepEqual(sourceOwners.get(target), [owner]);
});

test('M0 transcript command emits a report only for one complete matching input', t => {
  const directory = mkdtempSync(join(tmpdir(), 'm0 transcript-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'windows.log');
  const { output, host } = fixture(true);
  const digest = sha256(output);
  const command = join(import.meta.dirname, '../scripts/stability-gates/required-owner-m0.mjs');
  const args = ['--host', host, '--transcript', file, '--sha256', digest];
  const run = values => spawnSync(process.execPath, [command, ...values],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  writeFileSync(file, output, { flag: 'wx' });
  const accepted = run(args);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stderr, '');
  assert.deepEqual(JSON.parse(accepted.stdout), replay(output, host));
  for (const values of [args.slice(0, 4), [...args, '--host', host], [...args, 'other.log']]) {
    const rejected = run(values);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '');
    assert.match(rejected.stderr, /M0 transcript rejected/u);
  }
  writeFileSync(file, output.replaceAll('\r\n', '\n'));
  const rewritten = run(args);
  assert.equal(rewritten.status, 1);
  assert.equal(rewritten.stdout, '');
  assert.match(rewritten.stderr, /digest mismatch/u);
});
