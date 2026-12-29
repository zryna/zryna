export const resultFormat = 'zryna.checkout-evaluation-result.v2';
const legacyFormat = 'zryna.checkout-evaluation-result.v1';
const sha256 = /^[0-9a-f]{64}$/;

function processProblem(measurement) {
  if (!measurement) return 'missing-observation';
  if (measurement.processFailure === 'ETIMEDOUT') return 'timeout';
  if (measurement.processFailure) return 'process-failed';
  if (measurement.exit === 3) return 'compiler-rejected';
  return measurement.exit === 0 ? null : 'command-failed';
}

function buildProblem(build) {
  if (!build) return 'not-run';
  const problem = processProblem(build.measurement);
  if (problem) return problem;
  const { manifestSha256, artifactSha256 } = build.bind ?? {};
  if (typeof manifestSha256 !== 'string' || typeof artifactSha256 !== 'string' ||
      !sha256.test(manifestSha256) || !sha256.test(artifactSha256)) {
    return build.evidenceFailure ?? 'unverified-output';
  }
  return null;
}

export function agrees(candidate, clean) {
  if (buildProblem(candidate) || buildProblem(clean)) return null;
  return candidate.bind.manifestSha256 === clean.bind.manifestSha256 &&
    candidate.bind.artifactSha256 === clean.bind.artifactSha256;
}

function compilerFailures(arms) {
  const failures = [];
  for (const arm of arms) {
    const identity = { task: arm.task, group: arm.group, mode: arm.mode };
    if (arm.diagnosis && !arm.diagnosis.correct) {
      const { measurement } = arm.diagnosis;
      const problem = processProblem(measurement);
      failures.push({ ...identity, stage: 'diagnosis',
        reason: problem && problem !== 'compiler-rejected' ? problem : 'diagnosis-mismatch', measurement });
    }
    for (const attempt of arm.attempts) {
      for (const row of attempt.verification ?? []) {
        const reason = processProblem(row.measurement) ??
          (row.result === null ? 'unverified-output' : null);
        if (reason) failures.push({ ...identity, stage: 'run', attempt: attempt.number,
          export: row.export, input: row.input, reason, measurement: row.measurement });
      }
    }
    if (arm.builds) {
      for (const stage of ['candidate', 'clean']) {
        const build = arm.builds[stage];
        const reason = buildProblem(build);
        if (reason) failures.push({ ...identity, stage: stage + '-build',
          reason, measurement: build?.measurement ?? null });
      }
    }
  }
  return failures;
}

export function scoreReport(report) {
  const arms = report.arms.map(arm => ({
    ...arm, cleanAgreement: agrees(arm.builds?.candidate, arm.builds?.clean),
  }));
  return { ...report, format: resultFormat, arms,
    summary: summarize(arms), compilerFailures: compilerFailures(arms) };
}

export function rescoreReport(report, originalSha256) {
  if (report?.format !== legacyFormat || !Array.isArray(report.arms) || !sha256.test(originalSha256)) {
    throw new Error('expected a preserved version 1 evaluation report');
  }
  const rescored = scoreReport(report);
  return { ...rescored, rescoredFrom: { format: legacyFormat, sha256: originalSha256 } };
}

export function distribution(values) {
  const samples = values.filter(value => typeof value === 'number' && Number.isFinite(value))
    .sort((left, right) => left - right);
  const pick = quantile => samples[Math.ceil(quantile * samples.length) - 1] ?? null;
  return { samples: samples.length, missing: values.length - samples.length, p50: pick(0.5), p95: pick(0.95) };
}

export function summarize(arms) {
  const groups = {};
  for (const mode of ['lexical', 'semantic']) {
    const selected = arms.filter(arm => arm.group === 'held-out' && arm.mode === mode);
    const attempts = selected.flatMap(arm => arm.attempts);
    const reasons = {};
    for (const { outcome } of attempts) {
      if (outcome !== 'correct') reasons[outcome] = (reasons[outcome] ?? 0) + 1;
    }
    groups[mode] = {
      tasks: selected.length,
      firstPassCorrect: selected.filter(arm => arm.attempts[0]?.outcome === 'correct').length,
      finalCorrect: selected.filter(arm => arm.attempts.some(attempt => attempt.outcome === 'correct')).length,
      clean: {
        agree: selected.filter(arm => arm.cleanAgreement === true).length,
        disagree: selected.filter(arm => arm.cleanAgreement === false).length,
        missing: selected.filter(arm => arm.cleanAgreement === null).length,
      },
      attempts: attempts.length,
      failures: reasons,
      contextBytes: distribution(attempts.map(attempt => attempt.context?.bytes)),
      estimatedContextTokens: distribution(attempts.map(attempt => attempt.context?.estimatedTokens)),
      contextMs: distribution(attempts.map(attempt => attempt.context?.elapsedMs)),
      attemptMs: distribution(attempts.map(attempt => attempt.elapsedMs)),
      workerPeakRssKiB: distribution(attempts.map(attempt => attempt.context?.workerPeakRssKiB)),
    };
  }
  return groups;
}
