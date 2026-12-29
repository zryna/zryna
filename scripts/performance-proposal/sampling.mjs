import { fileURLToPath } from 'node:url';
import { runTrialChild } from './lifecycle.mjs';
import { controls, corpus, exactResult } from './model.mjs';

const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const { SystemRoot, WINDIR } = process.env;
const env = process.platform === 'win32' ? { SystemRoot, WINDIR } : {};

// Store only actual artifact results. An invalid count marks each empty slot.
export function cachedScale(run) {
  const { slots } = controls.cached;
  const table = new Int32Array(3 * slots).fill(-1);
  const stats = { bytes: table.byteLength, hits: 0, misses: 0, collisions: 0, bypasses: 0 };
  function scale(value, count) {
    if (count < 1 || count > 32768) {
      stats.bypasses++;
      return run(value, count);
    }
    const index = 3 * ((Math.imul(value, 0x9e3779b1) ^ count) & (slots - 1));
    if (table[index] === count && table[index + 1] === value) {
      stats.hits++;
      return table[index + 2];
    }
    const result = run(value, count);
    if (table[index] !== -1) stats.collisions++;
    stats.misses++;
    table[index] = count;
    table[index + 1] = value;
    table[index + 2] = result;
    return result;
  }
  return { scale, stats };
}

export async function measure(root, artifact, workload, plan, remaining, candidate = false, pair = 0) {
  const cached = candidate && plan.variant === 'cached';
  const interrupted = candidate && plan.variant === 'interrupted' && pair === controls.interrupted.pair;
  const mode = cached ? 'cached' : interrupted ? 'interrupted' : 'direct';
  const expected = corpus[workload].map(args => exactResult(...args));
  const checksum = (expected.reduce((sum, value) => (sum + value) | 0, 0) * plan.repeats) | 0;
  const receipt = JSON.stringify({ workload, digest: artifact.sha256, actual: expected, checksum }) + '\n';
  let stdout;
  try {
    stdout = await runTrialChild(process.execPath, [
      '--max-old-space-size=64', worker, artifact.file, artifact.target, workload, artifact.sha256, mode,
    ], { cwd: root, timeout: remaining(10_000), env });
  } catch (error) {
    if (interrupted && error.code === controls.interrupted.exitCode && error.stdout === receipt
      && error.stderrBytes === 0 && error.cleanupUnconfirmed === false) return undefined;
    throw error;
  }
  if (interrupted) throw new Error('expected worker interruption was not observed');
  const result = JSON.parse(stdout);
  if (cached && (result.cache?.bytes !== controls.cached.bytes || !result.cache.hits || !result.cache.misses)) {
    throw new Error('missing candidate cache observations');
  }
  const correct = Array.isArray(result.actual) && result.actual.length === expected.length
    && result.actual.every((value, index) => value === expected[index]) && result.checksum === checksum;
  return { ...result, correct };
}

export async function paired(root, artifacts, workload, plan, remaining, pairs) {
  for (let index = 0; index < plan.samples; index++) {
    const order = index % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    const pair = { order: order[0] + '-first' };
    pairs.push(pair);
    for (const variant of order) {
      const observation = await measure(root, artifacts[variant], workload, plan, remaining, variant === 'candidate', index + 1);
      if (observation === undefined) pair.interruption = controls.interrupted;
      else pair[variant] = observation;
    }
  }
}
