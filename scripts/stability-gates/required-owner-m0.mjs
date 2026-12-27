import assert from 'node:assert/strict';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';
import { foundationStages } from '../m4/evidence-foundations.mjs';
import { loadAndValidateManifest } from '../run-m0-conformance.mjs';
import { MAX_LOG, readSafe, sha256 } from './input.mjs';
import { CATALOGUE_PATH } from './required-owner-authority.mjs';
import { checkRequiredMaterials, parseRequiredDeclarations } from './required-owner-logs.mjs';
import { replayM0RustTargets } from './required-owner-m0-targets.mjs';

const root = resolve(import.meta.dirname, '../..');
const utf8 = new TextDecoder('utf-8', { fatal: true });

function defaultTargets(index, host) {
  const targets = new Map();
  for (const row of index.rows) {
    const library = row.target === 'lib';
    const stem = library ? row.package.replaceAll('-', '_') : row.target;
    const key = (library ? 'unit:' : 'integration:') + stem;
    const source = library ? 'src/lib.rs' : 'tests/' + row.target + '.rs';
    if (!targets.has(key)) targets.set(key, { package: row.package, source, rows: [] });
    const target = targets.get(key);
    assert.equal(target.package, row.package, 'unambiguous required Cargo target');
    if (row.hosts.includes(host)) target.rows.push(row);
  }
  return targets;
}

function matchIgnores(index, host, suites) {
  const required = defaultTargets(index, host);
  const seen = new Set(), ids = [];
  for (const suite of suites) {
    const key = suite.kind + ':' + suite.stem;
    const target = required.get(key);
    if (!target) {
      assert.equal(suite.ignored.length, 0, 'unexpected ignored Rust test outside its declared target');
      continue;
    }
    assert.equal(suite.source, target.source, 'required Cargo target source differs');
    assert(!seen.has(key), 'ambiguous required Cargo target');
    seen.add(key);
    assert.deepEqual([...suite.ignored].sort(), target.rows.map(row => row.fullTestName).sort(),
      'exact default ignored tests of ' + target.package + '/' + suite.stem);
    ids.push(...target.rows.map(row => row.id));
  }
  for (const [key, value] of required) {
    if (value.rows.length) assert(seen.has(key), 'missing required Cargo target ' + key);
  }
  return ids.sort();
}

export function verifyM0Transcript(bytes, { host, expectedSha256 }) {
  assert(['linux-x86_64', 'windows-x86_64'].includes(host), 'supported transcript host required');
  assert(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_LOG, 'bounded original M0 transcript required');
  assert(typeof expectedSha256 === 'string' && /^[a-f0-9]{64}$/u.test(expectedSha256), 'retained transcript SHA-256 required');
  const digest = sha256(bytes);
  assert.equal(digest, expectedSha256, 'retained transcript digest mismatch');
  const output = utf8.decode(bytes).replaceAll('\r\n', '\n');
  assert(!/[\u0000\r\u001b]/u.test(output), 'unambiguous plain UTF-8 M0 transcript required');
  const maxLines = 65_536;
  assert(output.split('\n', maxLines + 1).length <= maxLines, 'M0 transcript line limit');

  const manifest = loadAndValidateManifest();
  const windows = host === 'windows-x86_64';
  const platform = windows ? 'windows' : 'linux';
  const commands = manifest.commands.map(command => command.id);
  const completion = 'M0 conformance passed on ' + platform + ': ' + commands.length +
    ' commands, ' + manifest.coverage.length + ' registered proof suites.';
  assert(output.endsWith(completion + '\n'), 'complete M0 host banner must end the transcript');
  assert.deepEqual(output.match(/^[ \t]*\[M0\b.*$/gmu),
    commands.map((id, offset) => '[M0 ' + (offset + 1) + '/' + commands.length + '] ' + id),
    'exact M0 phase markers');
  const stages = foundationStages(output, { family: 'M0', expected: commands, completion });
  const rust = stages.find(stage => stage.id === 'rust-tests');
  const index = parseRequiredDeclarations(readSafe(root, CATALOGUE_PATH));

  const suites = replayM0RustTargets(rust.output, windows);
  const defaultIgnoredIds = matchIgnores(index, host, suites);
  const passed = suites.reduce((total, suite) => total + suite.passed, 0);
  assert(passed > 0, 'nonempty Rust execution inventory required');
  checkRequiredMaterials(index, (path, size) => readSafe(root, path, size));
  return { format: 'zryna.required-owner-m0-transcript.v1', host,
    transcript: { sha256: digest, bytes: bytes.length }, stages: stages.length,
    cargoTargets: suites.filter(suite => suite.kind !== 'doc').length,
    docTargets: suites.filter(suite => suite.kind === 'doc').length,
    rustPassed: passed, rustIgnored: defaultIgnoredIds.length,
    nestedRustExecutions: suites.reduce((total, suite) => total + suite.nested, 0),
    defaultIgnoredIds, rawIgnoredSubtracted: 0, sourceAuthenticated: false,
    hostAuthenticated: false, proofQualified: false, closureStatus: 'blocked' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, tokens } = parseArgs({ tokens: true, options: {
      host: { type: 'string' }, transcript: { type: 'string' }, sha256: { type: 'string' },
    } });
    assert(tokens.length === 3 && Object.keys(values).length === 3,
      'usage: node scripts/stability-gates/required-owner-m0.mjs --host HOST --transcript FILE --sha256 DIGEST');
    const path = resolve(values.transcript);
    const report = verifyM0Transcript(readSafe(dirname(path), basename(path), MAX_LOG),
      { host: values.host, expectedSha256: values.sha256 });
    process.stdout.write(JSON.stringify(report) + '\n');
  } catch (error) {
    process.stderr.write('M0 transcript rejected: ' + error.message + '\n');
    process.exitCode = 1;
  }
}
