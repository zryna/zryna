import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { sourcePath } from './evaluation-project.mjs';
import { digest } from './workspace.mjs';

const target = 'javascript';
const buildName = 'evaluation-build';
const compilerTimeoutMs = 45_000;

function invoke(compiler, root, command, file, stem, extra = []) {
  const args = [command, sourcePath(file), '--target', target, '--profile', 'control-flow-v1',
    '--name', stem, '--json', ...extra];
  const start = performance.now();
  const execution = spawnSync(compiler, args, {
    cwd: root, shell: false, windowsHide: true, timeout: compilerTimeoutMs, maxBuffer: 1024 * 1024,
    env: { ...process.env, CARGO_NET_OFFLINE: 'true', GIT_TERMINAL_PROMPT: '0' },
  });
  const observedMs = performance.now() - start;
  const processFailure = execution.error ? execution.error.code ?? 'process-failed'
    : execution.signal ?? (observedMs >= compilerTimeoutMs ? 'ETIMEDOUT' : null);
  let response;
  try { response = JSON.parse(execution.stdout ?? ''); }
  catch { response = null; }
  return {
    response, measurement: {
      elapsedMs: performance.now() - start, exit: execution.status,
      diagnostics: Array.isArray(response?.diagnostics) ? response.diagnostics.map(item => item?.code) : [],
      processFailure,
    },
  };
}

export function diagnosisMatches(response, measurement, expected) {
  return measurement.exit === 3 && measurement.processFailure === null &&
    response?.ok === false && response.manifest === null && measurement.diagnostics.includes(expected);
}

export function checkDiagnosis(compiler, root, task) {
  if (!task.diagnostic) return null;
  const { measurement, response } = invoke(compiler, root, 'build', task.entry, 'evaluation-diagnosis');
  return {
    expected: task.diagnostic,
    correct: diagnosisMatches(response, measurement, task.diagnostic),
    measurement,
  };
}

export function runResult(response, measurement) {
  if (measurement.exit !== 0 || measurement.processFailure !== null || response?.ok !== true ||
      !Array.isArray(response.results) || response.results.length !== 1) return null;
  const { target: observed, outcome } = response.results[0] ?? {};
  const value = outcome?.value?.value;
  return observed === target && outcome?.kind === 'returned' && outcome.value?.type === 'i32' &&
    typeof value === 'number' && (value | 0) === value ? value : null;
}

export function score(compiler, root, task, attempt) {
  const cases = [
    ...task.values.map(pair => ({ name: 'score', pair })),
    ...(task.preserve ?? []).map(pair => ({ name: 'local', pair })),
  ];
  const results = cases.map(({ name, pair: [input, expected] }, i) => {
    const { measurement, response } = invoke(compiler, root, 'run', task.output,
      'evaluation-run-' + attempt + '-' + i,
      ['--node', realpathSync(process.execPath), '--export', name, '--arg=i32:' + input]);
    return { export: name, input, expected, result: runResult(response, measurement), measurement };
  });
  const correct = results.every(row => row.result !== null && row.result === row.expected);
  let failure = null;
  if (!correct) {
    if (results.some(({ measurement }) => measurement.exit === 3 && measurement.processFailure === null)) {
      failure = 'compiler-rejected';
    } else {
      failure = results.some(row => row.result === null) ? 'verification-failed' : 'incorrect-result';
    }
  }
  return { correct, results, failure };
}

export function build(compiler, root, task) {
  const { measurement, response } = invoke(compiler, root, 'build', task.output, buildName);
  const bundle = '.zryna/out/' + buildName + '.build/';
  const manifestPath = bundle + 'zryna-manifest-v2.json';
  const artifactPath = 'javascript/' + buildName + '.mjs';
  if (measurement.exit !== 0 || measurement.processFailure !== null) return { measurement, bind: null };
  if (response?.ok !== true || response.manifest !== manifestPath) {
    return { measurement, bind: null, evidenceFailure: 'unverified-output' };
  }
  try {
    const bytes = readFileSync(join(root, manifestPath));
    const manifest = JSON.parse(bytes);
    const actual = readFileSync(join(root, bundle, artifactPath));
    const sha256 = digest(actual);
    const record = manifest.artifacts?.[0];
    if (manifest.artifacts?.length === 1 && manifest.entrypoint === sourcePath(task.output) &&
        record?.target === target && record.path === artifactPath &&
        record.bytes === actual.length && record.sha256 === sha256) {
      return { measurement, bind: { manifestSha256: digest(bytes), artifactSha256: sha256 } };
    }
  } catch {
    return { measurement, bind: null, evidenceFailure: 'unreadable-output' };
  }
  return { measurement, bind: null, evidenceFailure: 'unverified-output' };
}
