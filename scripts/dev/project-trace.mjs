import { release } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { SampleWorkspace } from './local-project.mjs';
import { identity, VerificationFailure, verify } from './project-check.mjs';
import { changes } from './project-sample.mjs';
import { digest } from './workspace.mjs';

const entry = 'main.zry';
const proposalsSha256 = '3f15d9512799532f1db9be6889c214fb99a876599da6540c91c0f126b6a45f4e';
const scenarios = [
  { stage: 'creation', goal: 'subtract', proposals: ['reverse', 'subtract'], cases: 4,
    examplesSha256: '372646038fd0e4c0a3c326ca3b614b8b236b2a847bb50b4091ad25f86992445e' },
  { stage: 'update', goal: 'positive', proposals: ['positive'], cases: 5,
    examplesSha256: '087d68d1b8368625453ae580c61f5bd8074572791843641404e3fbf0c5fdadf0' },
];
const jsonDigest = value => digest(JSON.stringify(value));
const elapsed = start => Math.ceil(performance.now() - start);
const failure = (error, phase) => error instanceof VerificationFailure
  ? error.details() : { phase, reason: 'operation-unavailable' };

async function exercise(workspace, stage, scenario, tools, signal) {
  const start = performance.now();
  let phase = 'planning';
  try {
    const proposals = scenario.proposals.map(name => ({ path: entry, text: changes[name] }));
    const plan = workspace.plan(scenario.goal, proposals, { check: true });
    stage.planMs = elapsed(start);
    const { task } = plan;
    if (!isDeepStrictEqual(plan.tools, tools) || task.examples.length !== scenario.cases ||
        jsonDigest(task.examples) !== scenario.examplesSha256 ||
        jsonDigest([changes.reverse, changes.subtract, changes.positive]) !== proposalsSha256) {
      stage.status = 'fixture-mismatch';
      return null;
    }
    stage.context = { bytes: Buffer.byteLength(JSON.stringify(task)) + 1,
      estimatedTokens: task.estimatedTokens, promptBytes: task.promptBytes };
    stage.testCases = scenario.cases;
    stage.pathScope = [plan.allowedSource, ...plan.generated];
    stage.inputSha256 = jsonDigest(workspace.current.files);
    phase = 'apply';
    const result = await workspace.apply(plan, {
      approve: plan.approval, check: true, execute: true, signal, captureBuild: true,
    });
    stage.status = result.status;
    stage.applyMs = result.elapsedMs;
    stage.history = result.history.map(({ advice, ...row }) =>
      ({ ...row, proposal: scenario.proposals[row.attempt - 1], adviceCode: advice?.code }));
    stage.firstPassCorrect = stage.history[0]?.result?.correct ?? null;
    stage.outputSha256 = jsonDigest(workspace.current.files);
    if (result.failure) stage.failure = result.failure;
    if (result.status !== 'accepted') return null;
    const accepted = stage.history.at(-1)?.result;
    const source = workspace.current.files[entry];
    if (accepted?.correct !== true || accepted.checked !== scenario.cases ||
        source !== changes[scenario.proposals.at(-1)] ||
        (scenario.stage === 'creation' && stage.history[0]?.result?.reason !== 'incorrect-result')) {
      stage.status = 'unexpected-project-result';
      return null;
    }
    stage.buildEvidence = accepted.buildEvidence ?? null;
    return { source, examples: task.examples, maximumMs: plan.maximumMs };
  } catch (error) {
    stage.planMs ??= elapsed(start);
    stage.status = signal.aborted ? 'interrupted' : 'operation-unavailable';
    stage.failure = failure(error, phase);
    return null;
  }
}

async function replay(stage, accepted, rebuild, signal) {
  if (signal.aborted) {
    stage.clean = { agreement: null, reason: 'interrupted' };
    return;
  }
  const start = performance.now();
  const phases = [];
  const budget = AbortSignal.any([signal, AbortSignal.timeout(accepted.maximumMs)]);
  try {
    const result = await rebuild(accepted.source, accepted.examples, budget, phases);
    const receipt = result.buildEvidence ?? null;
    const clean = { agreement: null, elapsedMs: elapsed(start), receipt, checked: result.checked };
    if (budget.aborted || performance.now() - start >= accepted.maximumMs) {
      clean.reason = signal.aborted ? 'interrupted' : 'deadline';
    } else if (!result.correct || result.checked !== stage.testCases) {
      clean.reason = 'recheck-failed';
    } else if (!stage.buildEvidence || !receipt) {
      clean.reason = 'unverified-build-output';
    } else {
      clean.agreement = isDeepStrictEqual(stage.buildEvidence, receipt);
      if (!clean.agreement) clean.reason = 'build-output-disagrees';
    }
    stage.clean = clean;
  } catch (error) {
    stage.clean = { agreement: null, elapsedMs: elapsed(start),
      ...failure(error, 'clean-replay'), ...(signal.aborted && { reason: 'interrupted' }) };
  } finally {
    if (phases.length) stage.clean.phases = phases;
  }
}

export async function projectTrace(workspace, tools, { rebuild, signal }) {
  const stages = [];
  const accepted = [];
  for (const scenario of scenarios) {
    const stage = { stage: scenario.stage, goal: scenario.goal, status: 'not-run', firstPassCorrect: null,
      history: [], clean: { agreement: null, reason: 'no-accepted-project' } };
    stages.push(stage);
    if (signal.aborted || (scenario.stage === 'update' && !accepted.length)) {
      stage.failure = { phase: 'planning', reason: signal.aborted ? 'interrupted' : 'creation-unavailable' };
      continue;
    }
    const candidate = await exercise(workspace, stage, scenario, tools, signal);
    if (candidate) accepted.push({ stage, candidate });
  }
  for (const { stage, candidate } of accepted) await replay(stage, candidate, rebuild, signal);
  const history = stages.flatMap(stage => stage.history);
  return {
    format: 'zryna.checkout-project-trace.v1',
    fixture: { name: 'missing-addend-project-v1', sha256: jsonDigest([scenarios, proposalsSha256]) },
    host: { platform: process.platform, arch: process.arch, release: release(), node: process.version },
    tools, target: 'javascript', context: 'semantic-project-plan',
    status: signal.aborted ? 'interrupted' : stages.every(stage => stage.clean.agreement === true) ? 'passed' : 'failed',
    stages,
    summary: {
      scheduled: stages.length, attempted: stages.filter(stage => stage.status !== 'not-run').length,
      firstPassCorrect: stages.filter(stage => stage.firstPassCorrect === true).length,
      finalAccepted: stages.filter(stage => stage.status === 'accepted').length,
      attempts: history.length,
      incorrectProposalsRejected: history.filter(row => row.result?.reason === 'incorrect-result').length,
      cleanAgreement: stages.filter(stage => stage.clean.agreement === true).length,
      cleanDisagreement: stages.filter(stage => stage.clean.agreement === false).length,
      missingCleanAgreement: stages.filter(stage => stage.clean.agreement === null).length,
      collectorPeakRssKiB: process.resourceUsage().maxRSS,
    },
    missing: { billedTokens: 'no-provider', childPeakRss: 'not-instrumented',
      processTreePeakRss: 'not-instrumented' },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const path = { type: 'string' };
    const { values } = parseArgs({ options: { compiler: path, semantic: path, checker: path } });
    const bindings = identity(values);
    const report = await projectTrace(new SampleWorkspace(values), bindings, {
      signal: interrupt.signal,
      rebuild: (source, examples, signal, phases) => verify(values.compiler, bindings, source, examples, signal,
        { captureBuild: true, phases }),
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = report.status === 'interrupted' ? 130 : 1;
  } catch {
    console.error('Usage: node scripts/dev/project-trace.mjs --compiler ABS_ZRYNA --semantic ABS_SEMANTIC_CONTEXT --checker ABS_DEVELOPMENT_CHECK');
    process.exitCode = 2;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
