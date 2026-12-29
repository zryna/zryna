import { execFile } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pinFile } from '../stability-gates/release-build-input.mjs';
import { commit } from '../structure/repository.mjs';
import { waitForCommand } from './command-close.mjs';
import { projectBuildEvidence } from './project-build-evidence.mjs';
import { digest } from './workspace.mjs';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const invoke = promisify(execFile);
const sample = 'tests/local-missing-addend';
const target = 'javascript';
const commandTimeoutMs = 60_000;

export class VerificationFailure extends Error {
  constructor(phase, reason, codes, { scratchRetained = false } = {}) {
    super(reason);
    this.phase = phase;
    this.reason = reason;
    this.codes = codes;
    this.scratchRetained = scratchRetained;
  }

  details() {
    return { phase: this.phase, reason: this.reason, ...(this.scratchRetained && { scratchRetained: true }) };
  }
}

export function identity({ compiler, semantic, checker }) {
  function executable(path) {
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path
        || (process.platform === 'win32' && !/^[A-Za-z]:\\[^:]+\.exe$/iu.test(path))) {
      throw new Error('select a trusted local executable');
    }
    return pinFile(path, 256 * 1024 * 1024).sha256;
  }
  return { checkout: commit(checkout, 'HEAD'), compiler: executable(compiler), semantic: executable(semantic),
    checker: executable(checker) };
}

function resultJson(output, phase) {
  try {
    return JSON.parse(output);
  } catch {
    throw new VerificationFailure(phase, 'invalid-response');
  }
}

export async function projectCommand(cwd, executable, args, signal, phase) {
  signal.throwIfAborted();
  const deadline = performance.now() + commandTimeoutMs;
  const pending = invoke(executable, args, {
    cwd, shell: false, windowsHide: true, timeout: commandTimeoutMs, maxBuffer: 1_048_576,
    env: { ...process.env, CARGO_NET_OFFLINE: 'true', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  // Let an admitted compiler drain on caller cancellation.
  const result = await waitForCommand(pending, deadline);
  const retain = { scratchRetained: true };
  if (!result) throw new VerificationFailure('cleanup', 'close-unconfirmed', undefined, retain);
  const [closedAt, { value, error }] = result;
  // execFile can report success after its timeout, and termination can close
  // the parent's streams while descendants are still using the scratch tree.
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    throw new VerificationFailure(phase, 'output-limit', undefined, retain);
  }
  if (closedAt >= deadline || pending.child.killed) {
    throw new VerificationFailure(phase, 'command-timeout', undefined, retain);
  }
  signal.throwIfAborted();
  if (!error) return value.stdout;
  if (error.code === 3 && phase !== 'checkout') {
    const response = resultJson(error.stdout, phase);
    if (response?.ok === false && response.manifest === null
        && Array.isArray(response.diagnostics) && response.diagnostics.length) {
      const codes = response.diagnostics.map(item => item?.code);
      if (codes.every(code => typeof code === 'string' && /^ZRYNA-[A-Z0-9]+$/u.test(code))) {
        throw new VerificationFailure(phase, 'compiler-rejected', codes);
      }
    }
    throw new VerificationFailure(phase, 'invalid-response');
  }
  throw new VerificationFailure(phase, 'command-failed');
}

// Every proposal is built in a clean local checkout. Only fixed, typed scalar calls are allowed.
export async function verify(trusted, tools, source, examples, signal, { captureBuild = false, phases } = {}) {
  const evidence = { build: false, checked: 0, correct: false };
  let scratch;
  let scratchRetained = false;
  let phase = 'prepare';
  let started = phases ? performance.now() : 0;
  function advance(next) {
    if (phases) {
      const now = performance.now();
      phases.push({ phase, elapsedMs: Math.ceil(now - started) });
      started = now;
    }
    phase = next;
  }
  try {
    scratch = mkdtempSync(join(tmpdir(), 'zr-app-'));
    const root = join(scratch, 'checkout');
    const compiler = join(scratch, process.platform === 'win32' ? 'zryna.exe' : 'zryna');
    copyFileSync(trusted, compiler, constants.COPYFILE_EXCL);
    if (pinFile(compiler, 256 * 1024 * 1024).sha256 !== tools.compiler) {
      throw new VerificationFailure(phase, 'compiler-changed');
    }
    advance('checkout');
    await projectCommand(scratch, 'git', ['-c', 'core.autocrlf=false', 'clone', '--quiet', '--template=',
      '--local', '--no-hardlinks', '--no-tags', '--', checkout, root], signal, phase);
    if (commit(root, 'HEAD') !== tools.checkout) throw new VerificationFailure(phase, 'checkout-changed');
    advance('stage-source');
    mkdirSync(join(root, sample));
    writeFileSync(join(root, sample, 'main.zry'), source, { flag: 'wx', mode: 0o600 });
    async function call(operation, suffix, extra) {
      advance(operation);
      const args = [operation, sample + '/main.zry', '--target', target, '--profile', 'control-flow-v1',
        '--provider', 'native', '--name', 'sample-' + suffix, '--json', ...extra];
      const response = resultJson(await projectCommand(root, compiler, args, signal, phase), phase);
      if (!response?.ok || response.command !== operation || !response.manifest
          || !Array.isArray(response.diagnostics) || response.diagnostics.length) {
        throw new VerificationFailure(phase, 'invalid-response');
      }
      return response;
    }
    const built = await call('build', 'clean', []);
    evidence.build = true;
    if (captureBuild) {
      advance('readback');
      evidence.buildEvidence = projectBuildEvidence(root, built.manifest, sample + '/main.zry', source);
    }
    for (const { args, expected } of examples) {
      const response = await call('run', 'case-' + evidence.checked, ['--node', process.execPath, '--export', 'missing',
        ...args.map(value => '--arg=i32:' + value)]);
      if (!Array.isArray(response.results)) throw new VerificationFailure(phase, 'invalid-response');
      const [row] = response.results;
      const value = row?.outcome;
      evidence.checked++;
      if (response.results.length !== 1 || row?.target !== target || value?.kind !== 'returned'
          || value.value?.type !== 'i32') return { ...evidence, reason: 'invalid-result' };
      if (value.value.value !== expected) {
        return { ...evidence, reason: 'incorrect-result', args, expected, observed: value.value.value };
      }
    }
    return { ...evidence, correct: true, testsSha256: digest(JSON.stringify(examples)) };
  } catch (error) {
    if (error instanceof VerificationFailure) {
      scratchRetained = error.scratchRetained;
      throw error;
    }
    throw new VerificationFailure(phase, signal.aborted ? 'cancelled' : 'unavailable');
  } finally {
    try {
      if (scratch && !scratchRetained) {
        advance('cleanup');
        rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      }
    } catch {
      throw new VerificationFailure('cleanup', 'remove-failed', undefined, { scratchRetained: true });
    } finally {
      advance(null);
    }
  }
}
