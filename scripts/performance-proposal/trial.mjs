import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { admitPatch, baseline, bottleneck, corpus, decide, entry, exactResult, makePlan, proposal, targets } from './model.mjs';

const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const workspace = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const material = fileURLToPath(new URL('./material.mjs', import.meta.url));
const clientFiles = [worker, material, fileURLToPath(import.meta.url),
  fileURLToPath(new URL('./model.mjs', import.meta.url)),
  fileURLToPath(new URL('../local-performance-proposal.mjs', import.meta.url))];
const environments = (() => {
  const { PATH, HOME, SystemRoot, WINDIR, USERPROFILE, TEMPDIR, TEMP, TMP, TMPDIR, RUSTUP_HOME,
    CARGO_HOME } = process.env;
  return {
    tooling: { PATH, HOME, SystemRoot, WINDIR, USERPROFILE, TEMPDIR, TEMP, TMP, TMPDIR, RUSTUP_HOME,
      CARGO_HOME, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    runtime: process.platform === 'win32' ? { SystemRoot, WINDIR } : {},
  };
})();

function processOutput(command, args, cwd, timeout, env) {
  return execFileSync(command, args, { cwd, env, timeout, encoding: 'utf8',
    maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

function git(root, args, timeout = 10_000) {
  return processOutput('git', ['--no-optional-locks', ...args], root, timeout, environments.tooling).trim();
}

function digestFile(path, limit) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.size > BigInt(limit)) throw new Error('tool or artifact size limit');
  const handle = openSync(path, 'r');
  const matches = stat => stat.isFile() && stat.size === before.size && stat.mtimeNs === before.mtimeNs
    && stat.ctimeNs === before.ctimeNs && stat.dev === before.dev && stat.ino === before.ino;
  try {
    const state = createHash('sha256');
    const buffer = Buffer.alloc(65_536);
    if (!matches(fstatSync(handle, { bigint: true }))) throw new Error('tool or artifact changed');
    let position = 0;
    while (position < Number(before.size)) {
      const count = readSync(handle, buffer, 0, Math.min(buffer.length, Number(before.size) - position), position);
      if (!count) throw new Error('tool or artifact changed');
      state.update(buffer.subarray(0, count));
      position += count;
    }
    if (!matches(fstatSync(handle, { bigint: true })) || !matches(lstatSync(path, { bigint: true }))) {
      throw new Error('tool or artifact changed');
    }
    return state.digest('hex');
  } finally {
    closeSync(handle);
  }
}

const clientIdentity = () => clientFiles.map(path => digestFile(path, 65536));

export function inspect(compiler, variant) {
  if (!isAbsolute(compiler) || !['linux', 'win32'].includes(process.platform) || process.arch !== 'x64') {
    throw new Error('supply an absolute trusted compiler on admitted x86-64 Linux or Windows');
  }
  const executable = realpathSync(compiler);
  const commit = git(workspace, ['rev-parse', '--verify', 'HEAD']);
  return { executable, plan: makePlan(commit, digestFile(executable, 1024 * 1024 * 1024), variant, clientIdentity()) };
}

export function verifyBuildSource(manifest, sourceSha256) {
  if (!isDeepStrictEqual(manifest?.sources, [{ id: 0, path: entry, sha256: sourceSha256 }]) ||
      !isDeepStrictEqual(manifest.edges, []) || typeof manifest.graph_sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(manifest.graph_sha256)) {
    throw Object.assign(new Error('compiler source does not match the approved trial'), {
      code: 'SOURCE_IDENTITY_MISMATCH',
    });
  }
}

function compile(root, compiler, name, target, sourceSha256, remaining) {
  const args = ['build', entry, '--provider', 'native', '--profile', 'control-flow-v1',
    '--target', target, '--root', root, '--name', name, '--json'];
  const response = JSON.parse(processOutput(compiler, args, root, remaining(25_000), environments.tooling));
  const bundle = join(root, '.zryna', 'out', name + '.build');
  const manifestPath = '.zryna/out/' + name + '.build/zryna-manifest-v2.json';
  if (!response.ok || response.manifest !== manifestPath) throw new Error('unexpected compiler bundle');
  const manifestFile = join(root, manifestPath);
  if (lstatSync(manifestFile).size > 65536) throw new Error('compiler manifest limit');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  verifyBuildSource(manifest, sourceSha256);
  const metadata = manifest.artifacts?.[0];
  const extension = target === 'javascript' ? 'mjs' : 'wasm';
  const relative = target + '/' + name + '.' + extension;
  if (manifest.version !== 2 || manifest.entrypoint !== entry || manifest.targets?.length !== 1
    || manifest.targets[0] !== target || manifest.artifacts.length !== 1 || metadata.path !== relative) {
    throw new Error('compiler artifact does not match the trial');
  }
  const file = join(bundle, relative);
  if (realpathSync(file) !== file || digestFile(file, 524288) !== metadata.sha256) {
    throw new Error('compiler artifact identity mismatch');
  }
  return { target, file, sha256: metadata.sha256, graph: manifest.graph_sha256 };
}

function measure(root, artifact, workload, plan, remaining) {
  const result = JSON.parse(processOutput(process.execPath, [
    '--max-old-space-size=64', worker, artifact.file, artifact.target, workload, artifact.sha256,
  ], root, remaining(10_000), environments.runtime));
  const expected = corpus[workload].map(args => exactResult(...args));
  const checksum = (expected.reduce((sum, value) => (sum + value) | 0, 0) * plan.repeats) | 0;
  const correct = Array.isArray(result.actual) && result.actual.length === expected.length
    && result.actual.every((value, index) => value === expected[index]) && result.checksum === checksum;
  return { ...result, correct };
}

function paired(root, artifacts, workload, plan, remaining, pairs) {
  for (let index = 0; index < plan.samples; index += 1) {
    const order = index % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline'];
    const pair = { order: order[0] + '-first' };
    pairs.push(pair);
    for (const variant of order) pair[variant] = measure(root, artifacts[variant], workload, plan, remaining);
  }
}

function validateCheckout(plan, remaining) {
  const listing = git(workspace, ['ls-tree', '-rl', plan.commit], remaining(5000)).split(/\r?\n/);
  if (listing.length > plan.maxCheckoutFiles) throw new Error('checkout file limit');
  let bytes = 0;
  const rows = listing.map(line => {
    const match = /^(100(?:644|755)) blob ([0-9a-f]{40}) +([0-9]+)\t([A-Za-z0-9_./@+-]+)$/.exec(line);
    if (!match || (bytes += Number(match[3])) > plan.maxCheckoutBytes
      || match[4].split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('checkout contains unsupported material or exceeds its byte limit');
    }
    return [match[4], Number(match[3]), match[1], match[2]];
  });
  return { rows, bytes };
}

// The worker opens files directly. No command interpreter or repository helper owns its handles.
export function verifyMaterial(root, inventory, remaining) {
  let result;
  try {
    const output = execFileSync(process.execPath, ['--max-old-space-size=64', material, root], {
      cwd: workspace, env: environments.runtime, input: JSON.stringify(inventory.rows),
      encoding: 'utf8', timeout: remaining(40_000), maxBuffer: 4096, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    result = JSON.parse(output);
  } catch (failure) {
    if (failure.code === 'ETIMEDOUT') throw failure;
    throw new Error('checkout material changed or content differs');
  }
  if (result.files !== inventory.rows.length || result.bytes !== inventory.bytes) {
    throw new Error('checkout material changed');
  }
  return result;
}

export function retireTrial(parent, scratch, owner) {
  try {
    const current = lstatSync(scratch, { bigint: true });
    if (parent !== realpathSync(tmpdir()) || !/^zryna-local-proposal-[A-Za-z0-9]{6}$/.test(basename(scratch))
      || dirname(scratch) !== parent || realpathSync(scratch) !== scratch || !current.isDirectory()
      || current.dev !== owner.dev || current.ino !== owner.ino) return 'identity-changed';
    rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 100 });
    return 'removed';
  } catch {
    return 'unconfirmed';
  }
}

export function trial({ executable, plan }, approval) {
  if (approval !== plan.approval || !isDeepStrictEqual(inspect(executable, plan.variant).plan, plan)) {
    throw new Error('approve the exact prospective plan first');
  }
  const parent = realpathSync(tmpdir());
  const scratch = mkdtempSync(join(parent, 'zryna-local-proposal-'));
  const owner = lstatSync(scratch, { bigint: true });
  const root = join(scratch, 'checkout');
  const start = process.hrtime.bigint();
  function remaining(cap) {
    const available = plan.maxTrialMs - Number((process.hrtime.bigint() - start) / 1_000_000n);
    if (available <= 0) throw new Error('trial time budget exhausted');
    return Math.min(available, cap);
  }
  const evidence = Object.fromEntries(targets.map(target => [target, {}]));
  let patch;
  let error;
  let cleanup;
  let phase = 'checkout-inventory';
  let checkout;
  try {
    const inventory = validateCheckout(plan, remaining);
    phase = 'checkout-clone';
    git(scratch, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=' + join(scratch, 'no-hooks'),
      'clone', '--quiet', '--template=', '--depth=1',
      '--no-tags', pathToFileURL(workspace).href, root], remaining(30_000));
    phase = 'checkout-revision';
    if (git(root, ['rev-parse', '--verify', 'HEAD'], remaining(5000)) !== plan.commit) {
      throw new Error('selected source revision changed');
    }
    phase = 'checkout-material';
    checkout = verifyMaterial(root, inventory, remaining);
    checkout.elapsedMs = Number((process.hrtime.bigint() - start) / 1_000_000n);
    mkdirSync(dirname(join(root, entry)), { recursive: true });
    writeFileSync(join(root, entry), baseline, { flag: 'wx', mode: 0o600 });
    const original = {};
    for (const target of targets) {
      phase = 'baseline-compile-' + target;
      original[target] = compile(root, executable, 'proposal_baseline_' + target, target,
        plan.baselineSha256, remaining);
    }
    for (const target of targets) {
      phase = 'baseline-probe-' + target;
      const row = evidence[target];
      row.probe = {
        short: measure(root, original[target], 'probeShort', plan, remaining),
        long: measure(root, original[target], 'probeLong', plan, remaining),
      };
      row.original = { sha256: original[target].sha256, graph: original[target].graph };
    }
    if (targets.every(target => evidence[target].probe.short.correct && evidence[target].probe.long.correct
      && bottleneck(evidence[target].probe, target))) {
      patch = proposal(plan);
      const admitted = admitPatch(plan, patch);
      if (readFileSync(join(root, entry), 'utf8') !== baseline) throw new Error('baseline source changed');
      writeFileSync(join(root, entry), admitted, { flag: 'w' });
      for (const target of targets) {
        const row = evidence[target];
        phase = 'candidate-compile-' + target;
        const candidate = compile(root, executable, 'proposal_candidate_' + target, target,
          plan.candidateSha256, remaining);
        row.candidate = { sha256: candidate.sha256, graph: candidate.graph };
        const artifacts = { baseline: original[target], candidate };
        phase = 'fixed-oracles-' + target;
        row.validation = Object.fromEntries(['fresh', 'heldOut'].map(workload =>
          [workload, {
            baseline: measure(root, artifacts.baseline, workload, plan, remaining),
            candidate: measure(root, artifacts.candidate, workload, plan, remaining),
          }]));
        row.correct = Object.values(row.validation).every(pair => pair.baseline.correct && pair.candidate.correct);
        if (row.correct) {
          for (const workload of ['fresh', 'heldOut']) {
            phase = 'paired-' + target + '-' + workload;
            row[workload] = [];
            paired(root, artifacts, workload, plan, remaining, row[workload]);
            row.correct &&= row[workload].every(pair => pair.baseline.correct && pair.candidate.correct);
          }
        }
      }
    }
    phase = 'final-identity';
    if (git(workspace, ['rev-parse', '--verify', 'HEAD'], remaining(5000)) !== plan.commit
      || digestFile(executable, 1024 * 1024 * 1024) !== plan.compilerSha256
      || JSON.stringify(clientIdentity()) !== JSON.stringify(plan.clientSha256)) {
      throw new Error('trial inputs changed');
    }
  } catch (failure) {
    let diagnostics = [];
    try {
      diagnostics = JSON.parse(failure.stdout).diagnostics
        .map(row => row.code).filter(code => /^ZRYNA-[A-Z][0-9]{4}$/.test(code));
    } catch {
      // Only compiler-owned diagnostic codes enter a review record.
    }
    const kind = failure.code === 'ETIMEDOUT' ? 'child-time-limit'
      : failure.code === 'SOURCE_IDENTITY_MISMATCH' ? 'source-identity-mismatch' : 'trial-unavailable';
    error = { kind, phase, diagnostics };
  } finally {
    cleanup = retireTrial(parent, scratch, owner);
  }
  const elapsedMs = Number((process.hrtime.bigint() - start) / 1_000_000n);
  if (!error && cleanup !== 'removed') error = { kind: 'cleanup-unconfirmed', phase: 'cleanup', diagnostics: [] };
  if (!error && elapsedMs > plan.maxTrialMs) error = { kind: 'trial-time-limit', phase: 'cleanup', diagnostics: [] };
  const decision = decide(evidence);
  if (error) decision.status = 'no-recommendation';
  return {
    format: 'zryna.local-performance-replay.v1', plan, checkout, patch, evidence, decision, error,
    elapsedMs, cleanup,
    rollback: patch ? 'Decline by leaving the reviewed source untouched. If applied separately, reverse only the exact patch.' : 'No candidate was generated.',
  };
}
