import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual, promisify } from 'node:util';
import { pinFile } from '../stability-gates/release-build-input.mjs';
import { waitForCommand } from './command-close.mjs';
import { closed, sourcePath, validDigest } from './semantic-graph.mjs';
import { digest } from './workspace.mjs';

const run = promisify(execFile);
const limit = 1024 * 1024;
const checkTimeoutMs = 30_000;
const unicodeMinus = Buffer.from('\u2212');
const format = 'zryna.diagnostic-fix.v1';

function requireValue(condition, message = 'invalid correction input') {
  if (!condition) throw new Error(message);
}

function name(value) {
  requireValue(/^[A-Za-z][A-Za-z0-9_-]{0,62}\.zry$/u.test(sourcePath(value)));
  return value;
}

function snapshot(session, entry, documents, version) {
  requireValue(Array.isArray(documents) && documents.length > 0 && documents.length <= 32);
  const seen = new Set();
  let bytes = 0;
  const files = documents.map(document => {
    requireValue(closed(document, ['path', 'text']));
    const path = name(document.path);
    const key = path.toLowerCase();
    const text = document.text;
    requireValue(!seen.has(key) && typeof text === 'string' && text.length <= limit && text.isWellFormed());
    seen.add(key);
    bytes += Buffer.byteLength(text);
    requireValue(bytes <= limit);
    return Object.freeze({ path, text });
  }).sort((a, b) => a.path < b.path ? -1 : 1);
  requireValue(files.some(file => file.path === entry) && Number.isSafeInteger(version));
  const revision = digest(JSON.stringify([session, entry, version, files]));
  return Object.freeze({ entry, version, revision, files: Object.freeze(files) });
}

function pin(binary) {
  requireValue(typeof binary === 'string' && isAbsolute(binary) && resolve(binary) === binary);
  if (process.platform === 'win32') requireValue(/^[A-Za-z]:\\[^:]+\.exe$/iu.test(binary));
  return pinFile(binary, 256 * limit);
}

// Only the caller-selected checker runs, in an isolated copy of the approved buffers.
async function check(binary, state, signal) {
  signal?.throwIfAborted();
  const root = mkdtempSync(join(tmpdir(), 'zr-fix-'));
  let closed = false;
  let invoked = false;
  try {
    for (const file of state.files) {
      writeFileSync(join(root, file.path), file.text, { flag: 'wx', mode: 0o600 });
    }
    const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
    const deadline = performance.now() + checkTimeoutMs;
    const pending = run(binary, [state.entry], {
      cwd: root, env, signal, timeout: checkTimeoutMs, maxBuffer: limit + 2,
      windowsHide: true, shell: false, encoding: 'buffer',
    });
    invoked = true;
    const settled = await waitForCommand(pending, deadline);
    requireValue(settled, 'native check close unconfirmed, scratch retained');
    closed = true;
    const [closedAt, { value: reply, error }] = settled;
    signal?.throwIfAborted();
    requireValue(closedAt < deadline, 'native check deadline exceeded');
    requireValue(!error || (error.code === 1 && !error.signal && !error.killed), 'native check unavailable');
    const result = reply ?? error;
    requireValue(!result.stderr.length, 'unexpected check output');
    const value = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(result.stdout));
    requireValue(value.format === 'zryna.native-check.v1' && value.profile === 'control-flow-v1'
      && value.report.schema_version === 2 && Array.isArray(value.report.diagnostics)
      && (value.graph === null ? result.code === 1 : result.code === undefined), 'invalid check output');
    return value;
  } finally {
    if (!invoked || closed) rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  }
}

function correction(session, state, result) {
  const [diagnostic] = result.report.diagnostics;
  if (result.graph !== null || result.report.diagnostics.length !== 1
      || diagnostic.code !== 'ZRYNA-F1501' || diagnostic.severity !== 'error') return null;
  const { kind, path, byte_start: start, byte_end: end } = diagnostic.location;
  if (kind !== 'source' || path !== state.entry) return null;
  const original = Buffer.from(state.files.find(file => file.path === path).text);
  if (!Number.isSafeInteger(start) || start < 0 || end !== start + unicodeMinus.length
      || !original.subarray(start, end).equals(unicodeMinus)) return null;
  const text = Buffer.concat([original.subarray(0, start), Buffer.from('-'), original.subarray(end)]).toString();
  const files = state.files.map(file => file.path === path ? { path, text } : file);
  return {
    candidate: snapshot(session, state.entry, files, state.version + 1),
    edit: { path, start, end, before: '\u2212', after: '-', sourceSha256: digest(original) },
  };
}

// The editor owns publication. No method opens the user's source tree for writing.
export class CorrectionSession {
  #binary;
  #entry;
  #session = randomUUID();
  #version = 1;
  #state;

  constructor({ binary, entry, documents }) {
    this.#entry = name(entry);
    this.#state = snapshot(this.#session, this.#entry, documents, this.#version);
    pin(binary);
    this.#binary = binary;
  }

  get current() { return this.#state; }

  replace(documents) {
    const version = ++this.#version;
    this.#state = null;
    const state = snapshot(this.#session, this.#entry, documents, version);
    requireValue(this.#version === version, 'stale correction update');
    this.#state = state;
  }

  async #inspect(signal) {
    signal?.throwIfAborted();
    const state = this.#state;
    if (!state) return null;
    const tool = pin(this.#binary);
    const original = await check(this.#binary, state, signal);
    requireValue(state === this.#state, 'stale correction');
    const fix = correction(this.#session, state, original);
    const after = fix && await check(this.#binary, fix.candidate, signal);
    requireValue(isDeepStrictEqual(tool, pin(this.#binary)), 'checker changed');
    requireValue(state === this.#state, 'stale correction');
    if (!fix || after.report.diagnostics.length || after.graph?.entry !== state.entry
        || !validDigest(after.graph.revision)) return null;
    const record = {
      format, code: 'ZRYNA-F1501', applicability: 'exact', version: state.version,
      revision: state.revision, checkerSha256: tool.sha256, checkedGraph: after.graph.revision,
      reason: 'Use ASCII minus for the mathematical minus sign.',
      alternatives: ['Leave the source unchanged and review the expression.'],
      edits: [fix.edit],
    };
    return { candidate: fix.candidate, preview: { ...record, approval: digest(JSON.stringify(record)) } };
  }

  async preview({ signal } = {}) {
    return (await this.#inspect(signal))?.preview ?? null;
  }

  async apply(preview, { approve, signal } = {}) {
    requireValue(validDigest(approve) && approve === preview?.approval, 'explicit approval required');
    const state = this.#state;
    requireValue(state && state.revision === preview.revision && state.version === preview.version, 'stale correction');
    const verified = await this.#inspect(signal);
    requireValue(verified && isDeepStrictEqual(verified.preview, preview)
      && verified.preview.approval === approve, 'unverified correction');
    signal?.throwIfAborted();
    requireValue(this.#state === state, 'stale correction');
    this.#version = verified.candidate.version;
    this.#state = verified.candidate;
    return this.#state;
  }
}
