import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { commandDigest, validateReceipt } from '../../scripts/stability-gates/evidence.mjs';
import { readSafe } from '../../scripts/stability-gates/input.mjs';
import { REGISTRY_SHA256, hostName, loadRegistry, select } from '../../scripts/stability-gates/registry.mjs';
import { git, snapshot } from '../../scripts/stability-gates/source.mjs';

const root = resolve(import.meta.dirname, '../..');
const modules = [
  'evidence', 'input', 'interruption', 'linux-tree', 'performance',
  'process', 'proof', 'registry', 'run', 'source',
];

// The fixture executes the real collector over a synthetic source tree. Its
// output is only a regression observation and cannot qualify a candidate.
export function prepareCollectorFixture(repository, fixture, readyPath) {
  mkdirSync(resolve(repository, 'scripts/stability-gates'), { recursive: true });
  for (const name of modules) {
    const relative = `scripts/stability-gates/${name}.mjs`;
    cpSync(resolve(root, relative), resolve(repository, relative));
  }
  cpSync(resolve(root, 'rust-toolchain.toml'), resolve(repository, 'rust-toolchain.toml'));
  mkdirSync(resolve(repository, 'tests'));
  cpSync(resolve(root, 'tests/stability-gates-v1.json'), resolve(repository, 'tests/stability-gates-v1.json'));
  const registry = JSON.parse(readFileSync(resolve(root, 'tests/stability-gates-v1.json'), 'utf8'));
  for (const { authority } of registry.contracts) {
    mkdirSync(resolve(repository, authority, '..'), { recursive: true });
    cpSync(resolve(root, authority), resolve(repository, authority));
  }
  const contractFiles = ['diagnostics-protocol-v2.test.mjs', 'm2-manifest-contract.test.mjs',
    'm3-public-docs.test.mjs', 'provider-conformance-v4.test.mjs', 'distribution-receipt-compatibility.test.mjs'];
  for (const name of contractFiles) writeFileSync(resolve(repository, 'tests', name),
    name === contractFiles[0] ? `import { spawn } from 'node:child_process';
spawn(process.execPath, [${JSON.stringify(fixture)}, 'child', ${JSON.stringify(readyPath)}, '', '', 'true'], { stdio: 'inherit' });
setInterval(() => {}, 1000);
` : "import test from 'node:test'; test('synthetic fixture', () => {});\n");
  git(repository, ['init', '--quiet', '--template=']);
  git(repository, ['-c', 'core.autocrlf=false', 'add', '.']);
  git(repository, ['-c', 'user.name=Stability test', '-c', 'user.email=stability@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.git/hooks', 'commit', '--quiet',
    '-m', 'synthetic interruption fixture']);
}

export function assertCollectorInterruption(repository, output, signal) {
  const record = JSON.parse(readFileSync(resolve(output, 'interruption.json'), 'utf8'));
  const host = hostName();
  const registry = loadRegistry(repository);
  const [current, ...uncollected] = select(registry, 'compatibility', host);
  assert.equal(record.format, 'zryna.stability-interruption.v1');
  assert.equal(record.registrySha256, REGISTRY_SHA256);
  assert.equal(record.status, 'interrupted');
  assert.equal(record.closureStatus, 'blocked');
  assert.equal(record.host, host);
  assert.equal(record.lane, 'compatibility');
  assert.equal(record.signal, signal);
  assert.deepEqual(record.source, snapshot(repository));
  assert.deepEqual(record.sourceAfter, record.source);
  assert.equal(record.sourceError, null);
  assert.deepEqual(record.completedResults, []);
  assert.equal(record.current.id, 'compatibility-contracts');
  assert.equal(record.current.id, current.id);
  assert.equal(record.current.commandSha256, commandDigest(current));
  assert.equal(record.current.observations.length, 1);
  const [observation] = record.current.observations;
  assert.equal(observation.error, 'ECANCELED');
  assert.equal(observation.signal, signal);
  assert.equal(observation.exitCode, null);
  assert(record.uncollectedGates.includes('compatibility-m1-portable'));
  assert.deepEqual(record.uncollectedGates, uncollected.map(gate => gate.id));
  assert(!existsSync(resolve(output, 'receipt.json')));
  const streams = ['stderr', 'stdout'];
  assert.deepEqual(readdirSync(resolve(output, 'logs')).sort(), streams.map(stream => `${current.id}-0.${stream}`));
  for (const stream of streams) {
    const log = observation[stream];
    assert.equal(log.path, `logs/${current.id}-0.${stream}`);
    const bytes = readFileSync(resolve(output, log.path));
    assert.equal(bytes.length, log.size);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), log.sha256);
  }
  assert.throws(() => validateReceipt(record, { registry, source: record.source, host, root: output }));
  return { observation, gate: current };
}

export function assertFirstCollectorGate(repository, trace, gate) {
  const bytes = readSafe(dirname(trace), basename(trace), 64 * 1024);
  const commands = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    .trimEnd().split('\n').map(line => JSON.parse(line));
  const gates = commands.filter(event => event.event === 'spawn');
  assert.equal(gates.length, 1, 'only the first collector gate may start');
  assert.equal(gates[0].command, gate.executable);
  assert.deepEqual(gates[0].args, gate.args);
  assert.equal(gates[0].cwd, repository);
}
