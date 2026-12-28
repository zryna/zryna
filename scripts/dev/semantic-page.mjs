import { readSync } from 'node:fs';
import { closed, declaredSymbol, sourcePath, validDigest } from './semantic-graph.mjs';
import { digest } from './workspace.mjs';
import { portablePath } from '../structure/policy.mjs';

const pageFormat = 'zryna.development-semantic-page.v1';
const deltaFormat = 'zryna.development-semantic-delta.v1';
const pageKeys = ['format', 'profile', 'query', 'revision', 'sourceRevision', 'compiler', 'selection', 'evidence',
  'requiredChecks', 'fullCheckAdvice', 'total', 'offset', 'next', 'items', 'estimatedTokens', 'digest'];
const tokenLimit = 8192;
const cursorPattern = /^([1-9][0-9]{0,4})\.([a-f0-9]{64})$/u;
const zeroDigest = '0'.repeat(64);
export const semanticChecks = Object.freeze(['preflight', 'm0', 'applicable hosted checks']);

const json = value => JSON.stringify(value);
const bytes = value => Buffer.byteLength(json(value)) + 1;
const estimate = value => Math.ceil(bytes(value) / 3);

export function semanticCost(value) {
  value.estimatedTokens = 0;
  while (value.estimatedTokens !== estimate(value)) value.estimatedTokens = estimate(value);
  return value;
}

function seal(fields) {
  const page = semanticCost({ ...fields, estimatedTokens: 0, digest: zeroDigest });
  const { digest: unused, ...signed } = page;
  page.digest = digest(json(signed));
  return page;
}

function cursorFor(revision, offset) {
  return offset + '.' + digest(json([revision, offset, pageFormat]));
}

function pageAt(header, rows, offset, tokens) {
  const items = [];
  const pack = () => seal({
    ...header,
    fullCheckAdvice: header.fullCheckAdvice || offset !== 0 || offset + items.length < rows.length,
    offset,
    next: offset + items.length === rows.length ? null : cursorFor(header.revision, offset + items.length),
    items: [...items],
  });
  while (offset + items.length < rows.length) {
    items.push(rows[offset + items.length]);
    if (pack().estimatedTokens > tokens) {
      items.pop();
      break;
    }
  }
  const page = pack();
  if (page.estimatedTokens > tokens || (!items.length && rows.length)) {
    throw new Error('raise --tokens to fit a complete semantic result');
  }
  return page;
}

export function semanticPage(view, { cursor, revision } = {}) {
  const { rows, ...header } = view;
  if (revision !== undefined && revision !== header.revision) throw new Error('stale semantic revision');
  let page = pageAt(header, rows, 0, header.query.tokens);
  if (cursor === undefined) return page;
  const match = cursorPattern.exec(cursor);
  if (!match) throw new Error('invalid semantic cursor');
  const offset = Number(match[1]);
  if (cursor !== cursorFor(header.revision, offset) || offset >= rows.length) {
    throw new Error('stale or invalid semantic cursor');
  }
  while (page.next && page.offset < offset) {
    const next = page.offset + page.items.length;
    if (page.next === cursor) return pageAt(header, rows, offset, header.query.tokens);
    if (next > offset) break;
    page = pageAt(header, rows, next, header.query.tokens);
  }
  throw new Error('semantic cursor is outside a page boundary');
}

function invalidPage() {
  throw new Error('expected an intact full semantic page and its digest');
}

function checkedTestsPath(path) {
  if (typeof path !== 'string' || !path.startsWith('tests/') || path.length > 240) invalidPage();
  try {
    portablePath(path);
  } catch {
    invalidPage();
  }
}

function validateEvidence(evidence) {
  if (!closed(evidence, ['declaredTests', 'execution', 'lexicalHints'])
    || !Array.isArray(evidence.declaredTests) || evidence.declaredTests.length > 1
    || !Array.isArray(evidence.lexicalHints) || evidence.lexicalHints.length > 2
    || evidence.execution !== 'not-observed') invalidPage();
  for (const test of evidence.declaredTests) {
    if (!closed(test, ['path', 'sha256', 'scope'])
      || !validDigest(test.sha256) || test.scope !== 'entrypoint') invalidPage();
    if (test.path !== 'apps/zryna/tests/m2_conformance.rs') checkedTestsPath(test.path);
  }
  for (const hint of evidence.lexicalHints) {
    if (!closed(hint, ['path', 'line']) || !Number.isSafeInteger(hint.line) || hint.line < 1) invalidPage();
    checkedTestsPath(hint.path);
  }
}

function validateRows(items, entry) {
  const scalar = new Set(['i32', 'bool']);
  let prior = '';
  for (const item of items) {
    sourcePath(item?.path);
    const rowKey = item.path + '\0' + (item.name ?? '');
    if (rowKey <= prior) invalidPage();
    prior = rowKey;
    if (item.kind === 'module') {
      if (!closed(item, ['kind', 'path', 'sha256']) || !validDigest(item.sha256)) invalidPage();
      continue;
    }
    if (item.kind !== 'function' || !closed(item,
      ['kind', 'path', 'name', 'span', 'hash', 'params', 'result', 'entryExport', 'calls', 'callers'])
      || !validDigest(item.hash) || !Array.isArray(item.params) || !item.params.every(type => scalar.has(type))
      || !scalar.has(item.result) || !Array.isArray(item.span) || item.span.length !== 2
      || !item.span.every(Number.isSafeInteger) || item.span[0] < 0 || item.span[1] <= item.span[0]
      || !Array.isArray(item.calls) || !Array.isArray(item.callers)
      || typeof item.entryExport !== 'boolean' || item.entryExport && item.path !== entry) invalidPage();
    if (declaredSymbol(item.name).includes('::')) invalidPage();
    for (const edges of [item.calls, item.callers]) {
      let prior = '';
      for (const edge of edges) {
        if (!declaredSymbol(edge).includes('::') || edge <= prior) invalidPage();
        prior = edge;
      }
    }
  }
}

function matchPage(previous, expected) {
  if (!validDigest(expected) || !closed(previous, pageKeys) || previous.format !== pageFormat || previous.profile !== 'control-flow-v1'
    || previous.digest !== expected || !closed(previous.query, ['entry', 'symbol', 'tokens', 'hints'])
    || !validDigest(previous.revision) || !validDigest(previous.sourceRevision) || !validDigest(previous.compiler)
    || !Array.isArray(previous.items) || !Number.isSafeInteger(previous.total)
    || !Number.isSafeInteger(previous.offset) || previous.offset < 0
    || previous.offset + previous.items.length > previous.total
    || previous.total > 0 && previous.items.length === 0
    || !Number.isInteger(previous.query.tokens) || previous.query.tokens < 256
    || previous.query.tokens > tokenLimit || typeof previous.query.hints !== 'boolean'
    || typeof previous.fullCheckAdvice !== 'boolean'
    || !['all', 'unique', 'ambiguous', 'empty'].includes(previous.selection)
    || json(previous.requiredChecks) !== json(semanticChecks) || previous.estimatedTokens !== estimate(previous)
    || previous.estimatedTokens > previous.query.tokens) invalidPage();
  const { digest: unused, ...signed } = previous;
  if (digest(json(signed)) !== expected) invalidPage();
  const next = previous.offset + previous.items.length;
  if (previous.next !== (next === previous.total ? null : cursorFor(previous.revision, next))) invalidPage();
  sourcePath(previous.query.entry);
  if (previous.query.symbol !== null) declaredSymbol(previous.query.symbol);
  validateEvidence(previous.evidence);
  validateRows(previous.items, previous.query.entry);
  if ((previous.next !== null || previous.offset || previous.selection === 'ambiguous'
    || previous.selection === 'empty' || !previous.evidence.declaredTests.length)
    && !previous.fullCheckAdvice) invalidPage();
  return previous;
}

export function readSemanticPage(expected) {
  if (process.stdin.isTTY) throw new Error('pipe a previous full semantic page to standard input');
  if (!validDigest(expected)) throw new Error('expected the previous full semantic page digest');
  const bounded = Buffer.alloc(tokenLimit * 3 + 3);
  let length = 0;
  while (length < bounded.length) {
    const amount = readSync(0, bounded, length, bounded.length - length);
    if (!amount) break;
    length += amount;
  }
  if (length === bounded.length) throw new Error('previous semantic page exceeds its byte budget');
  let text;
  let page;
  try {
    text = new TextDecoder('utf-8', { fatal: true })
      .decode(bounded.subarray(0, length)).replace(/\r?\n$/u, '');
    page = JSON.parse(text);
  } catch {
    throw new Error('expected compact semantic page JSON');
  }
  if (json(page) !== text) throw new Error('expected compact semantic page JSON');
  return matchPage(page, expected);
}

export function semanticDelta(page, previous, expected) {
  matchPage(previous, expected);
  if (json(page.query) !== json(previous.query) || page.offset !== previous.offset) {
    throw new Error('previous semantic page has a different query');
  }
  if (page.digest === previous.digest) {
    const unchanged = semanticCost({ format: deltaFormat, base: expected, result: page.digest, unchanged: true });
    return bytes(unchanged) < bytes(page) ? unchanged : page;
  }
  const positions = new Map(previous.items.map((row, index) => [json(row), index]));
  const { items, estimatedTokens, digest: result, ...fields } = page;
  const delta = semanticCost({ format: deltaFormat, base: expected, result, fields,
    items: items.map(row => positions.get(json(row)) ?? row), fullTokens: estimatedTokens });
  return bytes(delta) < bytes(page) ? delta : page;
}

export function applySemanticDelta(previous, change, expected) {
  matchPage(previous, expected);
  if (change?.format === pageFormat) {
    const replacement = matchPage(change, change.digest);
    if (json(replacement.query) !== json(previous.query) || replacement.offset !== previous.offset) {
      throw new Error('replacement semantic page has a different query');
    }
    return replacement;
  }
  const invalid = () => { throw new Error('invalid semantic delta'); };
  if (change?.format !== deltaFormat || change.base !== expected || !validDigest(change.result)
    || change.estimatedTokens !== estimate(change) || change.estimatedTokens > previous.query.tokens) invalid();
  if (closed(change, ['format', 'base', 'result', 'unchanged', 'estimatedTokens'])
    && change.unchanged === true && change.result === expected) return previous;
  if (!closed(change, ['format', 'base', 'result', 'fields', 'items', 'fullTokens', 'estimatedTokens'])
    || !Array.isArray(change.items)) invalid();
  const items = change.items.map(row => {
    if (typeof row !== 'number') return row;
    if (!Number.isSafeInteger(row) || row < 0 || row >= previous.items.length) invalid();
    return previous.items[row];
  });
  const restored = seal({ ...change.fields, items });
  if (restored.digest !== change.result || restored.estimatedTokens !== change.fullTokens
    || json(restored.query) !== json(previous.query) || restored.offset !== previous.offset) invalid();
  return matchPage(restored, change.result);
}
