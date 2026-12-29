import assert from 'node:assert/strict';
import { lstatSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { hostName, loadRegistry, select } from '../../scripts/stability-gates/registry.mjs';
import { snapshot } from '../../scripts/stability-gates/source.mjs';
import { assertFirstCollectorGate } from './collector.mjs';

export const forcedExitCode = 0xe4180002;

// This verifies the observation made by the fixture's external job owner.
// It issues neither a lane receipt nor an authenticated host claim.
export function assertForcedCollectorStop(repository, output, trace, sourceBefore, observation) {
  assert.equal(observation.mode, 'ForceCollector', 'explicit forced collector mode');
  assert.equal(observation.exitCode, forcedExitCode, 'observed forced exit code');
  assert(Number.isSafeInteger(observation.activeBeforeInput) && observation.activeBeforeInput >= 3,
    'collector and its fixture descendants were live');
  assert(Number.isSafeInteger(observation.activeAfterCollectorExit) && observation.activeAfterCollectorExit > 0,
    'the collector exited before the observer stopped its live descendants');
  assert.equal(observation.activeAfterExit, 0, 'owned job must be empty before handle closure');

  const [gate] = select(loadRegistry(repository), 'compatibility', hostName());
  assert.equal(gate.id, 'compatibility-contracts');
  assertFirstCollectorGate(repository, trace, gate);
  assert.deepEqual(snapshot(repository), sourceBefore, 'source must remain unchanged across the stop');

  assert(lstatSync(output).isDirectory(), 'real collector output directory required');
  assert.deepEqual(readdirSync(output), ['logs'], 'hard stop must not publish a receipt or interruption journal');
  const logs = resolve(output, 'logs');
  assert(lstatSync(logs).isDirectory(), 'real collector log directory required');
  assert.deepEqual(readdirSync(logs), [], 'active first gate did not publish completed logs');
}
