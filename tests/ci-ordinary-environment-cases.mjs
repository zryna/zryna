// Project just the isolated userspace into the previous two-step runtime check.
import assert from 'node:assert/strict';
import { parseDocument } from 'yaml';

const setupText = `      - name: Prepare reviewed ordinary sanitizer userspace
        timeout-minutes: 14
        env:
          M5_PREFIX_CANDIDATE: \${{ github.event.pull_request.head.sha || github.sha }}
        run: python3 -B scripts/m5/owned_environment.py prepare
`;
const setup = {
  name: 'Prepare reviewed ordinary sanitizer userspace',
  'timeout-minutes': 14,
  env: { M5_PREFIX_CANDIDATE: '${{ github.event.pull_request.head.sha || github.sha }}' },
  run: 'python3 -B scripts/m5/owned_environment.py prepare',
};
const execute = 'python3 -B scripts/m5/owned_environment.py execute';
const previous = 'python3 -B scripts/m5/collect_owned_sanitizer_runtime.py --output "$RUNNER_TEMP/m5-ordinary-sanitizer-runtime"';

export function withoutOrdinaryEnvironment(candidate) {
  // Synthetic transfer fixtures predating M7 have the original host invocation.
  if (!Object.hasOwn(candidate.jobs, 'm7-platform')) return candidate;
  const copy = structuredClone(candidate);
  const steps = copy.jobs.preflight.steps;
  assert.equal(steps.at(-4).name, 'Upload ordinary sanitizer compiler prefix');
  assert.deepEqual(steps.at(-3), setup);
  assert.equal(steps.at(-2).name, 'Execute reviewed ordinary sanitizer runtime');
  assert.equal(steps.at(-2).run, execute);
  assert.equal(steps.at(-1).name, 'Upload reviewed ordinary sanitizer runtime');
  steps.at(-2).run = previous;
  steps.splice(-3, 1);
  return copy;
}

export function withoutOrdinaryEnvironmentText(text) {
  assert(typeof text === 'string' && Buffer.byteLength(text) <= 512 * 1024);
  const doc = parseDocument(text, { uniqueKeys: true });
  assert.deepEqual(doc.errors, []);
  const current = doc.toJS();
  assert(Object.hasOwn(current.jobs, 'm7-platform'));
  withoutOrdinaryEnvironment(current);
  assert.equal(text.split(setupText).length, 2, 'one exact userspace preparation');
  assert.equal(text.split(`        run: ${execute}\n`).length, 2, 'one exact runtime invocation');
  return text.replace(setupText, '').replace(execute, previous);
}
