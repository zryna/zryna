import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostName, loadRegistry, select } from '../scripts/stability-gates/registry.mjs';
import { snapshot } from '../scripts/stability-gates/source.mjs';
import { prepareCollectorFixture } from './stability-gates-fixtures/collector.mjs';
import { assertForcedCollectorStop, forcedExitCode } from './stability-gates-fixtures/forced-collector.mjs';

test('forced collector observer rejects incomplete, graceful and substituted proof records', t => {
  // Synthetic inputs exercise the observer on supported hosts without sending signals.
  const root = mkdtempSync(join(tmpdir(), 'zryna-forced-observer-'));
  t.after(() => rmSync(root, { recursive: true }));
  const repository = join(root, 'source');
  const output = join(root, 'evidence');
  const trace = join(root, 'lifetime.jsonl');
  prepareCollectorFixture(repository, join(root, 'owned-tree.mjs'), join(root, 'ready.json'));
  const source = snapshot(repository);
  mkdirSync(join(output, 'logs'), { recursive: true });
  const [gate] = select(loadRegistry(repository), 'compatibility', hostName());
  const launch = { event: 'spawn', command: gate.executable, args: gate.args, cwd: repository };
  const writeTrace = (...events) => writeFileSync(trace, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  const observation = {
    mode: 'ForceCollector', exitCode: forcedExitCode, activeBeforeInput: 7,
    activeAfterCollectorExit: 6, activeAfterExit: 0,
  };
  const validate = (changes = {}) =>
    assertForcedCollectorStop(repository, output, trace, source, { ...observation, ...changes });

  writeTrace(launch);
  assert.doesNotThrow(() => validate());
  for (const [changes, reason] of [
    [{ mode: 'Collector' }, /explicit forced collector mode/],
    [{ exitCode: 130 }, /observed forced exit code/],
    [{ activeBeforeInput: 2 }, /fixture descendants were live/],
    [{ activeAfterCollectorExit: 0 }, /live descendants/],
    [{ activeAfterExit: 1 }, /owned job must be empty/],
  ]) assert.throws(() => validate(changes), reason);

  writeTrace(launch, { ...launch, command: 'cargo' });
  assert.throws(() => validate(), /only the first collector gate/);
  writeTrace({ ...launch, args: [...launch.args, '--ignored'] });
  assert.throws(() => validate());
  writeTrace(launch);
  for (const name of ['receipt.json', 'interruption.json', 'logs/compatibility-contracts-0.stdout']) {
    const path = join(output, name);
    writeFileSync(path, '{}');
    assert.throws(() => validate(), /hard stop must not publish|active first gate did not publish/);
    rmSync(path);
  }
  assert.doesNotThrow(() => validate());
  writeFileSync(join(repository, 'tests/diagnostics-protocol-v2.test.mjs'), 'changed');
  assert.throws(() => validate(), /clean source required/);
});
