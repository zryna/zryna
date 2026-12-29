import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { removeOwned, sha } from './source.mjs';

const OUTPUT_LIMIT = 2 * 1024 * 1024;
const BUNDLE_LIMIT = 16 * 1024 * 1024;
const CLEANUP_EXIT_STATUS = 6;
export const PROFILE = 'control-flow-v1';

function child(root, executable, args, stdin = 'ignore') {
  return spawn(executable, args, { cwd: root, stdio: [stdin, 'pipe', 'pipe'], shell: false, windowsHide: true });
}

function cleanupUnconfirmed(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: 'cleanup-unconfirmed' });
}

export function processResult(root, executable, args) {
  return new Promise((done, fail) => {
    const process = child(root, executable, args);
    const out = [];
    let length = 0;
    process.stderr.resume();
    process.on('error', fail);
    process.stdout.on('data', bytes => {
      length += bytes.length;
      if (length <= OUTPUT_LIMIT) out.push(bytes);
    });
    process.on('close', (status, signal) => {
      const text = length <= OUTPUT_LIMIT ? Buffer.concat(out).toString('utf8') : null;
      done({ status, signal, text });
    });
  });
}

function checkBody(result, entry) {
  if (result?.format !== 'zryna.native-check.v1' || result.profile !== PROFILE
    || result.report?.schema_version !== 2 || !Array.isArray(result.report.diagnostics)
    || result.graph !== null && (result.graph?.entry !== entry || !/^[0-9a-f]{64}$/.test(result.graph.revision))) {
    throw new Error('unexpected native check response');
  }
  return result;
}

export async function cold(root, executable, entry) {
  const { status, text } = await processResult(root, executable, [entry]);
  if (text === null || (status !== 0 && status !== 1)) throw new Error('cold native check unavailable');
  const result = checkBody(JSON.parse(text), entry);
  if ((result.graph !== null) !== (status === 0)) throw new Error('inconsistent native check response');
  return { mode: 'cold', result };
}

export function warm(root, executable) {
  const process = child(root, executable, ['--warm'], 'pipe');
  const stream = createInterface({ input: process.stdout, crlfDelay: Infinity });
  let pending;
  let unavailable;
  let observedBytes = 0;
  function stop(error) {
    unavailable ??= error;
    pending?.reject(unavailable);
    pending = undefined;
  }
  process.stdin.on('error', stop);
  process.stderr.resume();
  process.on('error', stop);
  const closed = new Promise(resolve => process.on('close', () => {
    stop(new Error('incremental check closed'));
    resolve();
  }));
  process.stdout.prependListener('data', bytes => {
    observedBytes += bytes.length;
    if (observedBytes > OUTPUT_LIMIT) {
      stream.close();
      process.stdout.destroy();
      process.stdin.end();
      stop(new Error('incremental check output limit exceeded'));
    }
  });
  stream.on('line', line => {
    const request = pending;
    if (!request) {
      stop(new Error('unexpected incremental check output'));
      return;
    }
    try {
      const reply = JSON.parse(line);
      if (reply.revision !== request.revision) throw new Error('stale incremental check response');
      pending = undefined;
      if (reply.error !== undefined) {
        request.reject(new Error('incremental check unavailable for this revision'));
        return;
      }
      request.resolve({ mode: 'warm', result: checkBody(reply.result, request.entry), impact: reply.impact });
    } catch (error) {
      request.reject(error);
      stop(error);
    }
  });
  return {
    check(revision, entry) {
      if (unavailable) return Promise.reject(unavailable);
      if (pending) return Promise.reject(new Error('incremental check already in progress'));
      return new Promise((resolve, reject) => {
        pending = { revision, entry, resolve, reject };
        observedBytes = 0;
        process.stdin.write(JSON.stringify({ revision, entry, documents: [] }) + '\n');
      });
    },
    async close() {
      process.stdin.end();
      await closed;
    },
  };
}

export const newStem = () => 'devloop_' + randomUUID().replaceAll('-', '');

const outputs = {
  javascript: ['ecmascript-module', 'mjs'],
  webassembly: ['core-webassembly-module', 'wasm'],
  native: ['linux-x86-64-relocatable-object', 'o'],
};

function readBounded(path, limit) {
  const stat = lstatSync(path);
  if (realpathSync(path) !== path || !stat.isFile() || stat.size > limit) {
    throw new Error('unexpected compiler output path or length');
  }
  const bytes = readFileSync(path);
  if (bytes.length !== stat.size) throw new Error('compiler output changed during capture');
  return bytes;
}

function compilerResponse(text, status, command) {
  let response;
  try {
    response = JSON.parse(text);
  } catch (cause) {
    throw cleanupUnconfirmed('compiler closed without a valid result', cause);
  }
  if (status < 0 || status >= CLEANUP_EXIT_STATUS || response?.version !== 1 || response.command !== command
    || response.ok !== (status === 0) || !Array.isArray(response.diagnostics)) {
    throw cleanupUnconfirmed('compiler closed without a valid result');
  }
  return response;
}

export async function observe(root, options, command, stem, expectedRevision) {
  const { compiler, entry, target, exported, args } = options;
  const outputParent = join(root, '.zryna', 'out');
  const bundle = join(outputParent, stem + '.' + command);
  if (existsSync(bundle)) throw new Error('development output name already exists');
  const prior = ['--profile', PROFILE, '--provider', 'native', '--root', root, '--target', target,
    '--name', stem, '--node', process.execPath, '--json'];
  if (command === 'run') prior.push('--export', exported, ...args.map(argument => '--arg=' + argument));
  let retainBundle = false;
  try {
    const { text, status, signal } = await processResult(root, compiler, [command, entry, ...prior]);
    if (signal !== null || status === null || status === CLEANUP_EXIT_STATUS) {
      throw cleanupUnconfirmed('compiler could not confirm cleanup');
    }
    if (text === null) throw cleanupUnconfirmed('compiler process closed without a bounded result');
    const response = compilerResponse(text, status, command);
    if (status !== 0) {
      if (existsSync(bundle)) throw new Error('failed compiler invocation left a bundle');
      return { status, response };
    }
    const manifestPath = '.zryna/out/' + stem + '.' + command + '/zryna-manifest-v2.json';
    if (response.manifest !== manifestPath) throw new Error('compiler selected an unexpected manifest');
    const manifestBytes = readBounded(join(root, manifestPath), OUTPUT_LIMIT);
    const manifest = JSON.parse(manifestBytes);
    const targets = target === 'all' ? Object.keys(outputs) : [target];
    if (manifest.graph_sha256 !== expectedRevision || manifest.entrypoint !== entry || manifest.stem !== stem
      || manifest.version !== 2 || manifest.profile !== 'zryna-control-flow-v1' || manifest.command !== command
      || JSON.stringify(manifest.targets) !== JSON.stringify(targets) || manifest.artifacts?.length !== targets.length) {
      throw new Error('compiler bundle does not match the checked source and target');
    }
    const artifacts = manifest.artifacts.map((descriptor, index) => {
      const selected = targets[index];
      const [kind, extension] = command === 'run' && selected === 'native'
        ? ['linux-x86-64-invocation-executable', 'elf'] : outputs[selected];
      const path = selected + '/' + stem + '.' + extension;
      if (descriptor.path !== path || descriptor.kind !== kind || descriptor.target !== selected) {
        throw new Error('compiler selected an unexpected artifact');
      }
      const bytes = readBounded(join(bundle, path), BUNDLE_LIMIT);
      if (descriptor.bytes !== bytes.length || descriptor.sha256 !== sha(bytes)) {
        throw new Error('compiler artifact bytes differ from the manifest');
      }
      return { target: selected, digest: descriptor.sha256, bytes };
    });
    const typed = manifest.results.map(({ target, outcome }) => {
      if (outcome.kind !== 'returned') throw new Error('unexpected scalar outcome');
      return { target, outcome: { kind: 'returned', value: { type: outcome.type, value: outcome.value } } };
    });
    if (!isDeepStrictEqual(typed, response.results)) {
      throw new Error('compiler response disagrees with the manifest');
    }
    return { status, response, manifest: manifestBytes, artifacts };
  } catch (error) {
    retainBundle = error.code === 'cleanup-unconfirmed';
    throw error;
  } finally {
    if (!retainBundle) {
      try {
        removeOwned(outputParent, bundle);
      } catch (cause) {
        throw cleanupUnconfirmed('local bundle cleanup could not be confirmed', cause);
      }
    }
  }
}
