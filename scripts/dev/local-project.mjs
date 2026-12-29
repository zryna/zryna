import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { performance } from 'node:perf_hooks';
import { CorrectionSession } from './diagnostic-fix.mjs';
import { identity, VerificationFailure, verify } from './project-check.mjs';
import { describe, paths, render, sourceFor } from './project-sample.mjs';
import { digest } from './workspace.mjs';

const hash = data => digest(JSON.stringify(data));
const file = 'main.zry';
const target = 'javascript';
const maximumMs = 240_000;
const snapshot = (session, version, files) => Object.freeze({ version, revision: hash([session, version, files]),
  files: Object.freeze({ ...files }) });

function requireValue(value, reason) {
  if (!value) throw new Error(reason);
}

function reviewed(proposals, limit) {
  requireValue(Array.isArray(proposals) && proposals.length > 0 && proposals.length <= 3,
    'supply up to three explicit proposals');
  requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 3, 'invalid attempt budget');
  return Array.from(proposals, sourceFor);
}

// Publication is a single immutable editor workspace swap. No user file is overwritten.
export class SampleWorkspace {
  #tools;
  #session = randomUUID();
  #current = snapshot(this.#session, 0, {});
  #previous;
  #busy = false;
  #manual = false;

  constructor({ compiler, semantic, checker }) {
    this.#tools = Object.freeze({ compiler, semantic, checker });
  }

  get current() { return this.#current; }

  edit(path, text) {
    requireValue(paths.includes(path) && Object.hasOwn(this.#current.files, path)
      && typeof text === 'string' && text.length <= 16384 && text.isWellFormed(), 'edit outside sample');
    this.#current = snapshot(this.#session, this.#current.version + 1, { ...this.#current.files, [path]: text });
    this.#manual = true;
    this.#previous = undefined;
  }

  plan(goal, proposals, { check = false, attempts = 2 } = {}) {
    requireValue(check === true, 'approve local checking first');
    const current = this.#current;
    const sources = reviewed(proposals, attempts);
    requireValue(!this.#manual, 'preserve manual edits');
    requireValue(goal === 'subtract' || (goal === 'positive' && current.files[file]), 'start with subtraction');
    let tools;
    try {
      tools = identity(this.#tools);
    } catch {
      throw new VerificationFailure('planning', 'identity-unavailable');
    }
    let task;
    try {
      task = describe(current.files[file], goal, this.#tools.semantic);
    } catch {
      throw new VerificationFailure('planning', 'task-unavailable');
    }
    const steps = sources.map(source => render(source, goal, task.examples));
    const record = {
      format: 'zryna.local-project-plan.v1', revision: current.revision, goal, tools, task,
      allowedSource: file, generated: paths.slice(1), attempts, alternatives: steps,
      target, maximumMs,
    };
    return { ...record, approval: hash(record) };
  }

  async apply(plan, { approve, check, execute, signal, captureBuild = false } = {}) {
    requireValue(check === true && execute === true, 'approve checking and local execution separately');
    requireValue(typeof approve === 'string' && approve === plan?.approval, 'approve the exact plan');
    const current = this.#current;
    requireValue(!this.#busy && current.revision === plan.revision, 'busy or stale plan');
    const history = [];
    const start = performance.now();
    const expires = start + maximumMs;
    let expected;
    const report = (status, failure) => ({ status, history, before: current.revision, after: this.#current.revision,
      elapsedMs: Math.ceil(performance.now() - start), estimatedContextTokens: expected?.task.estimatedTokens ?? null,
      pathScope: [...paths], target, ...(failure ? { failure } : {}) });
    if (signal?.aborted) return report('interrupted', { phase: 'planning', reason: 'cancelled' });
    requireValue(Array.isArray(plan.alternatives) && plan.alternatives.length <= 3, 'invalid alternatives');
    const sources = plan.alternatives.map(step => ({ path: file, text: step[file] }));
    const planningTimeout = () => report('budget-exhausted', { phase: 'planning', reason: 'deadline' });
    try {
      expected = this.plan(plan.goal, sources, { check, attempts: plan.attempts });
    } catch (error) {
      if (!(error instanceof VerificationFailure)) throw error;
      if (performance.now() >= expires) return planningTimeout();
      return report('verification-unavailable', { phase: error.phase, reason: error.reason });
    }
    requireValue(isDeepStrictEqual(plan, expected) && expected.approval === approve, 'modified plan');
    const remaining = Math.ceil(expires - performance.now());
    if (remaining <= 0) return planningTimeout();
    const deadline = AbortSignal.timeout(remaining);
    const active = signal ? AbortSignal.any([deadline, signal]) : deadline;
    let phase = 'verify';
    const checkpoint = () => {
      active.throwIfAborted();
      if (performance.now() >= expires) throw new VerificationFailure(phase, 'deadline');
    };
    this.#busy = true;
    try {
      for (const files of expected.alternatives.slice(0, expected.attempts)) {
        phase = 'verify';
        checkpoint();
        const entry = { attempt: history.length + 1, sourceSha256: digest(files[file]), bytes: Buffer.byteLength(files[file]) };
        history.push(entry);
        if (this.#current !== current) return report('source-changed');
        if (isDeepStrictEqual(current.files, files)) return report('already-applied');
        if (captureBuild) entry.phases = [];
        const attemptStarted = captureBuild ? performance.now() : 0;
        try {
          entry.result = await verify(this.#tools.compiler, expected.tools, files[file], expected.task.examples, active,
            { captureBuild, phases: entry.phases });
        } catch (error) {
          if (!(error instanceof VerificationFailure) || error.reason !== 'compiler-rejected') throw error;
          entry.result = { build: error.phase === 'run', checked: 0, correct: false,
            phase: error.phase, reason: error.reason, codes: error.codes };
          phase = 'diagnostic-preview';
          const session = new CorrectionSession({
            binary: this.#tools.checker, entry: file, documents: [{ path: file, text: files[file] }],
          });
          const preview = await session.preview({ signal: active });
          if (preview) entry.advice = { code: preview.code, edits: preview.edits, approval: preview.approval };
        } finally {
          if (captureBuild) entry.elapsedMs = Math.ceil(performance.now() - attemptStarted);
        }
        checkpoint();
        if (this.#current !== current) return report('source-changed');
        if (!entry.result.correct) continue;
        phase = 'verify-identity';
        if (!isDeepStrictEqual(identity(this.#tools), expected.tools)) {
          throw new VerificationFailure(phase, 'inputs-changed');
        }
        const next = snapshot(this.#session, current.version + 1, files);
        checkpoint();
        this.#previous = current;
        this.#current = next;
        return report('accepted');
      }
      return report('no-passing-proposal');
    } catch (error) {
      const known = error instanceof VerificationFailure;
      const failure = known ? error.details() : { phase, reason: 'unavailable' };
      const timedOut = active.aborted ? active.reason === deadline.reason : performance.now() >= expires;
      if (active.aborted || timedOut) {
        if (failure.phase !== 'cleanup') failure.reason = timedOut ? 'deadline' : 'cancelled';
        return report(timedOut ? 'budget-exhausted' : 'interrupted', failure);
      }
      return report('verification-unavailable', failure);
    } finally {
      this.#busy = false;
    }
  }

  previewRollback() {
    requireValue(!this.#busy && this.#previous, 'rollback unavailable');
    const record = { format: 'zryna.local-project-rollback.v1', revision: this.#current.revision,
      restoreRevision: this.#previous.revision, files: this.#previous.files };
    return { ...record, approval: hash(record) };
  }

  rollback(preview, { approve } = {}) {
    requireValue(typeof approve === 'string' && approve === preview?.approval, 'approve the exact rollback');
    const expected = this.previewRollback();
    requireValue(isDeepStrictEqual(preview, expected) && expected.approval === approve, 'stale or modified rollback');
    this.#current = snapshot(this.#session, this.#current.version + 1, expected.files);
    this.#previous = undefined;
    return this.#current;
  }
}
