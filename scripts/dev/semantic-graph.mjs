import { spawnSync } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { pinFile } from '../stability-gates/release-build-input.mjs';
import { portablePath } from '../structure/policy.mjs';
import { readSafeBytes } from '../structure/repository.mjs';
import { digest } from './workspace.mjs';

const graphLimit = 65_536;
const digestPattern = /^[a-f0-9]{64}$/u;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const scalar = new Set(['i32', 'bool']);
const unavailable = {
  'workspace-unavailable': 'workspace-unavailable',
  'source-rejected': 'source-rejected',
  'response-too-large': 'graph-too-large',
};

export function closed(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function validDigest(value) {
  return typeof value === 'string' && digestPattern.test(value);
}

export function sourcePath(path) {
  if (typeof path !== 'string' || path.length > 240 || !path.endsWith('.zry')
    || ['.git', 'target', 'node_modules'].includes(path.split('/')[0])) {
    throw new Error('expected a portable checkout-relative .zry path');
  }
  try {
    return portablePath(path);
  } catch {
    throw new Error('expected a portable checkout-relative .zry path');
  }
}

export function declaredSymbol(value) {
  if (typeof value !== 'string' || value.length > 497) throw new Error('invalid declared symbol');
  const parts = value.split('::');
  if (parts.length > 2 || parts.at(-1).length > 255 || !identifier.test(parts.at(-1))) throw new Error('invalid declared symbol');
  if (parts.length === 2) sourcePath(parts[0]);
  return value;
}

function requireGraph(condition) {
  if (!condition) throw new Error('invalid semantic graph');
}

function unsigned(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function id(value) {
  requireGraph(Array.isArray(value) && value.length === 2 && value.every(unsigned));
  return value.join(':');
}

function edges(values) {
  requireGraph(Array.isArray(values));
  const keys = values.map(id);
  requireGraph(new Set(keys).size === keys.length);
  return new Set(keys);
}

function exactJson(raw, maximum) {
  requireGraph(Buffer.isBuffer(raw) && raw.length > 1 && raw.length <= maximum);
  let text;
  let value;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    value = JSON.parse(text);
  } catch {
    throw new Error('invalid semantic graph JSON');
  }
  requireGraph(text === JSON.stringify(value) + '\n');
  return value;
}

export function verifiedRows(root, entry, raw) {
  const graph = exactJson(raw, graphLimit);
  requireGraph(closed(graph, ['format', 'profile', 'revision', 'entry', 'focus', 'modules', 'functions'])
    && graph.format === 'zryna.semantic-context.v1' && graph.profile === 'control-flow-v1'
    && graph.entry === entry && graph.focus === null && validDigest(graph.revision)
    && Array.isArray(graph.modules) && Array.isArray(graph.functions));
  const modules = new Map();
  const paths = new Set();
  let total = 0;
  for (const item of graph.modules) {
    requireGraph(closed(item, ['id', 'path', 'sha256']) && unsigned(item.id)
      && validDigest(item.sha256) && !modules.has(item.id));
    const path = sourcePath(item.path);
    requireGraph(!paths.has(path.toLowerCase()));
    paths.add(path.toLowerCase());
    let raw;
    try {
      raw = readSafeBytes(root, path);
    } catch {
      throw new Error('semantic graph source is unreadable inside the checkout');
    }
    total += raw.length;
    requireGraph(total <= 64 * 1024 * 1024 && digest(raw) === item.sha256);
    modules.set(item.id, { path, sha256: item.sha256, raw });
  }
  requireGraph([...modules.values()].some(item => item.path === entry));
  const functions = new Map();
  const symbols = new Set();
  for (const item of graph.functions) {
    requireGraph(closed(item, ['id', 'name', 'span', 'params', 'result', 'entryExport', 'calls', 'callers']));
    const key = id(item.id);
    const module = modules.get(item.id[0]);
    requireGraph(module && !functions.has(key) && typeof item.name === 'string'
      && item.name.length <= 255 && identifier.test(item.name)
      && Array.isArray(item.span) && item.span.length === 2 && item.span.every(unsigned)
      && item.span[0] < item.span[1] && item.span[1] <= module.raw.length
      && Array.isArray(item.params) && item.params.every(type => scalar.has(type))
      && scalar.has(item.result) && typeof item.entryExport === 'boolean'
      && (!item.entryExport || module.path === entry));
    const symbol = module.path + '::' + item.name;
    requireGraph(!symbols.has(symbol));
    symbols.add(symbol);
    functions.set(key, { symbol, item, module, calls: edges(item.calls), callers: edges(item.callers) });
  }
  const rows = [...modules.values()].map(({ path, sha256 }) => ({ kind: 'module', path, sha256 }));
  for (const [key, { item, module, calls, callers }] of functions) {
    for (const callee of calls) requireGraph(functions.get(callee)?.callers.has(key));
    for (const caller of callers) requireGraph(functions.get(caller)?.calls.has(key));
    const names = set => [...set].map(id => functions.get(id).symbol).sort();
    rows.push({ kind: 'function', path: module.path, name: item.name, span: item.span,
      hash: digest(module.raw.subarray(...item.span)), params: item.params, result: item.result,
      entryExport: item.entryExport, calls: names(calls), callers: names(callers) });
  }
  const order = (a, b) => a < b ? -1 : Number(a > b);
  rows.sort((a, b) => order(a.path, b.path) || order(a.name ?? '', b.name ?? ''));
  return { sourceRevision: graph.revision, rows };
}

export function inspectGraph(root, entry, binary, spawn = spawnSync) {
  sourcePath(entry);
  const windows = process.platform === 'win32';
  if (typeof binary !== 'string' || !isAbsolute(binary) || resolve(binary) !== binary
    || (windows && !/^[A-Za-z]:\\[^:]+\.exe$/iu.test(binary))) {
    throw new Error('select an absolute direct semantic_context executable with --binary');
  }
  let tool;
  try {
    tool = pinFile(binary, 256 * 1024 * 1024);
  } catch {
    throw new Error('semantic_context binary is unavailable or not a direct regular file');
  }
  const env = windows && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const args = [entry, '--max-bytes', String(graphLimit)];
  const result = spawn(binary, args, { cwd: root, env, shell: false, windowsHide: true,
    maxBuffer: graphLimit, timeout: 30_000 });
  let current;
  try {
    current = pinFile(binary, 256 * 1024 * 1024);
  } catch {
    throw new Error('semantic_context binary changed during query');
  }
  if (JSON.stringify(tool) !== JSON.stringify(current)) throw new Error('semantic_context binary changed during query');
  if (result.error || result.signal || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr)) {
    return { reason: 'graph-process-failed' };
  }
  if (result.status === 0 && !result.stderr.length) {
    return { ...verifiedRows(root, entry, result.stdout), toolSha256: tool.sha256 };
  }
  if (result.status === 2 && !result.stdout.length) {
    const failure = exactJson(result.stderr, 1024);
    if ((closed(failure, ['error']) || closed(failure, ['error', 'diagnostic'])
      && typeof failure.diagnostic === 'string' && /^ZRYNA-[A-Z0-9]+$/u.test(failure.diagnostic))
      && Object.hasOwn(unavailable, failure.error)) return { reason: unavailable[failure.error] };
  }
  return { reason: 'graph-process-failed' };
}
