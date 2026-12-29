import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { arch, platform, release, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readStableFile } from '../m4/registry-files.mjs';
import { pinFile } from '../stability-gates/release-build-input.mjs';
import { commit } from '../structure/repository.mjs';
import { gather } from './evaluation-attempt.mjs';
import { readCheckoutInventory, recordMaterial, verifyCheckout, verifyFixtures } from './evaluation-material.mjs';
import {
  applyProposal, concurrentChange, freshProject, loadSuite, proposalInput, restore, snapshot,
} from './evaluation-project.mjs';
import { createEvaluationScratch } from './evaluation-scratch.mjs';
import { rescoreReport, scoreReport } from './evaluation-summary.mjs';
import { build, checkDiagnosis, score } from './evaluation-verify.mjs';
import { digest } from './workspace.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));

async function attemptEdit(options, task, root, mode, attempt, rejected) {
  const { compiler, tool, suite, signal, diagnosis, material } = options;
  const start = performance.now();
  const taskInput = proposalInput(task);
  const checkFiles = (phase, files) => !material ||
    recordMaterial(material.checks, phase, () => verifyFixtures(root, files), attempt);
  const unavailable = measurement => ({
    ...measurement, outcome: 'material-unavailable', elapsedMs: performance.now() - start,
  });
  if (!await checkFiles('before-context', material?.files)) {
    return unavailable({ number: attempt, context: null, candidate: null });
  }
  const before = snapshot(root, taskInput.files);
  const gathered = await gather({
    root, task: taskInput, mode, binary: tool, tokens: suite.contextTokens, attempt, rejected,
  }, { interrupt: Boolean(task.interruptFirst && attempt === 1), signal });
  const measurement = { number: attempt, context: gathered.context, candidate: gathered.proposal?.file ?? null };

  if (gathered.failure || !gathered.proposal) {
    assert.deepEqual(snapshot(root, taskInput.files), before, 'context attempt changed checkout');
    return { ...measurement, outcome: gathered.failure ?? gathered.context?.reason ?? 'no-proposal',
      elapsedMs: performance.now() - start };
  }

  if (task.concurrentFirst && attempt === 1) {
    const suffix = concurrentChange(root, task.concurrentFirst);
    if (material) material.files = { ...material.files,
      [task.concurrentFirst]: material.files[task.concurrentFirst] + suffix };
  }
  if (!await checkFiles('before-proposal', material?.files)) return unavailable(measurement);
  const beforeApply = snapshot(root, taskInput.files);
  let approved;
  const applied = applyProposal(root, taskInput, gathered.proposal, material && (files => { approved = files; }));
  if (applied !== 'applied') {
    assert.deepEqual(snapshot(root, taskInput.files), beforeApply, 'rejected patch changed input');
    return { ...measurement, outcome: applied, elapsedMs: performance.now() - start };
  }

  if (!await checkFiles('before-score', approved)) return unavailable(measurement);
  const result = score(compiler, root, task, attempt);
  const outcome = result.failure ?? (diagnosis?.correct === false ? 'diagnosis-mismatch' : 'correct');
  if (outcome !== 'correct') {
    restore(root, beforeApply);
    assert.deepEqual(snapshot(root, taskInput.files), beforeApply, 'failed candidate was not restored');
  } else if (material) {
    material.files = approved;
  }
  return { ...measurement, outcome, verification: result.results,
    elapsedMs: performance.now() - start };
}

async function trial(options, task, mode) {
  const { revision, temporary, suite, compiler, signal, inventory } = options;
  const scratch = createEvaluationScratch(temporary);
  const root = join(scratch.path, 'candidate');
  const cleanRoot = join(scratch.path, 'clean');
  const material = inventory ? { checks: [], files: task.sources } : undefined;
  const attempts = [];
  const rejected = [];
  const trialResult = { task: task.id, kind: task.kind, group: task.group, mode, diagnosis: null, attempts,
    ...(material && { material: material.checks }) };
  async function prepare(project, files, phase) {
    if (!material) {
      freshProject(repository, revision, project, files);
      return true;
    }
    return recordMaterial(material.checks, phase, async () => {
      const start = performance.now();
      freshProject(repository, revision, project, files);
      const cloned = performance.now();
      const verified = await verifyCheckout(project, inventory, files);
      return { ...verified, checkoutMs: cloned - start, verificationMs: performance.now() - cloned };
    });
  }
  try {
    if (!await prepare(root, task.sources, 'candidate-checkout')) return trialResult;
    const diagnosis = checkDiagnosis(compiler, root, task);
    trialResult.diagnosis = diagnosis;
    for (let attempt = 1; attempt <= suite.attemptsPerArm && !signal.aborted; attempt++) {
      const result = await attemptEdit({ ...options, diagnosis, material }, task, root, mode, attempt, rejected);
      attempts.push(result);
      if (result.outcome === 'correct' || result.outcome === 'material-unavailable') break;
      if (result.candidate && ['incorrect-result', 'edit-precondition'].includes(result.outcome)) {
        rejected.push(result.candidate);
      }
    }
    if (attempts.at(-1)?.outcome === 'correct' && !signal.aborted) {
      const files = material?.files ?? snapshot(root, proposalInput(task).files);
      if (!await prepare(cleanRoot, files, 'clean-checkout')) return trialResult;
      if (material && !await recordMaterial(material.checks, 'candidate-before-build', () => verifyFixtures(root, files))) {
        return trialResult;
      }
      const candidate = build(compiler, root, task);
      const clean = build(compiler, cleanRoot, task);
      trialResult.builds = { candidate, clean };
    }
    return trialResult;
  } finally {
    if (!material?.checks.some(check => check.scratchRetained)) await scratch.cleanup();
  }
}

export async function evaluate({ compiler, tool, signal, materialVerified = false }) {
  const suite = loadSuite();
  const revision = commit(repository, 'HEAD');
  const compilerIdentity = pinFile(compiler, 256 * 1024 * 1024).sha256;
  const graphIdentity = pinFile(tool, 256 * 1024 * 1024).sha256;
  const report = {
    cohort: materialVerified ? 'material-verified' : 'cold',
    suite: { format: suite.format, sha256: suite.fixtureDigest, tokens: suite.contextTokens,
      maxAttempts: suite.attemptsPerArm },
    revision, host: { platform: platform(), arch: arch(), release: release(), node: process.version },
    executables: { compilerSha256: compilerIdentity, semanticExampleSha256: graphIdentity },
    missing: { billedTokens: 'no-provider', compilerPeakRss: 'not-instrumented',
      processTreePeakRss: 'not-instrumented', persistentSession: 'not-evaluated' },
    arms: [],
  };
  let inventory;
  if (materialVerified) {
    const start = performance.now();
    inventory = readCheckoutInventory(repository, revision);
    report.materialInventory = { files: inventory.rows.length, bytes: inventory.bytes,
      elapsedMs: performance.now() - start };
  }
  const temporary = realpathSync(tmpdir());
  for (const [index, task] of suite.tasks.entries()) {
    const modes = index % 2 ? ['semantic', 'lexical'] : ['lexical', 'semantic'];
    for (const mode of modes) {
      if (!signal.aborted) {
        report.arms.push(await trial({ compiler, tool, signal, temporary, suite, revision, inventory }, task, mode));
      }
    }
  }
  report.status = signal.aborted ? 'interrupted' : 'complete';
  return scoreReport(report);
}

function selected(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) {
    throw new Error('select explicit absolute compiler and semantic example executables');
  }
  return path;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = 'usage: node scripts/dev/evaluation.mjs --compiler ABSOLUTE_EXE --semantic ABSOLUTE_EXE [--material-verified]\n' +
    '       node scripts/dev/evaluation.mjs --rescore-evidence ABSOLUTE_REPORT';
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const { values } = parseArgs({ options: { compiler: { type: 'string' }, semantic: { type: 'string' },
      'rescore-evidence': { type: 'string' }, 'material-verified': { type: 'boolean' }, help: { type: 'boolean' } } });
    if (values.help) console.log(usage);
    else {
      let report;
      if (values['rescore-evidence'] !== undefined) {
        if (values.compiler !== undefined || values.semantic !== undefined || values['material-verified'] ||
            !isAbsolute(values['rescore-evidence'])) {
          throw new Error('rescoring requires one absolute report path');
        }
        const original = readStableFile(values['rescore-evidence'], 8 * 1024 * 1024, 'evaluation report');
        report = rescoreReport(JSON.parse(original), digest(original));
      } else {
        report = await evaluate({ compiler: selected(values.compiler), tool: selected(values.semantic),
          signal: interrupt.signal, materialVerified: values['material-verified'] === true });
      }
      console.log(JSON.stringify(report, null, 2));
      if (report.status === 'interrupted') process.exitCode = 130;
      else if (report.arms.some(arm => arm.cleanAgreement !== true)) process.exitCode = 1;
    }
  } catch (error) {
    console.error('[development evaluation] ' + error.message);
    process.exitCode = 2;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
