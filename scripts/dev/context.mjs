import { readSync } from 'node:fs';
import { sources, digest } from './workspace.mjs';

const testPath = /(?:^|\/)(?:tests?|fixtures)(?:[./_]|$)|(?:^|[./_])tests?\./;
const definition = /\b(?:fn|function|type|class|struct|const|enum|trait|interface|mod|async)\s+$/;
// Keep source offsets stable for non-ASCII text with expanding case mappings.
const fold = text => /[^\x00-\x7f]/.test(text)
  ? text.replace(/[A-Z]/g, char => char.toLowerCase()) : text.toLowerCase();
const word = char => Boolean(char && /[a-zA-Z0-9_]/.test(char));
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const compare = (a, b) => a < b ? -1 : Number(a > b);
const estimate = value => Math.ceil(bytes(value) / 3);

function matchLine(line, key) {
  const folded = fold(line);
  let score = 0;
  let index = -1;
  for (let i = folded.indexOf(key); i !== -1; i = folded.indexOf(key, i + key.length)) {
    const before = line[i - 1];
    const after = line[i + key.length];
    if (word(before) || word(after)) continue;
    const quoted = (before === '"' || before === "'") && after === before;
    const rank = definition.test(line.slice(Math.max(0, i - 24), i)) ? 8
      : quoted ? 7 : line.slice(Math.max(0, i - 2), i) === '::' ? 6 : after === '(' ? 5 : 3;
    if (rank > score) {
      score = rank;
      index = i;
    }
    if (score === 8) break;
  }
  return { score, index };
}

function locate(file, key, lineNumber, around) {
  const path = file.path.toLowerCase();
  const exact = path === key;
  const pathHit = path.includes(key);
  if (lineNumber && !exact) return;
  if (!pathHit && !fold(file.text).includes(key)) return;
  const lines = file.text.split(/\r?\n/);
  if (lineNumber && (lineNumber > lines.length || !lines[lineNumber - 1] && lineNumber === lines.length)) {
    throw new Error('line outside source');
  }
  let best = { score: exact ? 10 : pathHit ? 2 : 0, index: 0, line: lineNumber || 1 };
  if (!exact) {
    for (const [i, line] of lines.entries()) {
      const hit = matchLine(line, key);
      if (hit.score > best.score) best = { ...hit, line: i + 1 };
    }
  }
  if (!best.score) return;
  const start = Math.max(0, best.index - 80);
  const line = best.line;
  const snippet = lines[line - 1].slice(start, start + 200).trim();
  if (around) {
    best.start = Math.max(1, line - around);
    best.excerpt = lines.slice(best.start - 1, line + around).join('\n');
  }
  return { ...best, snippet, path: file.path, owner: file.id, hash: file.sha,
    kind: testPath.test(file.path) ? 'test' : 'source' };
}

function rank(rows) {
  rows.sort((a, b) => b.score - a.score || compare(a.path, b.path));
  // Keep a matching test visible on the first page, even for common keywords.
  const test = rows.findIndex(row => row.kind === 'test');
  if (test > 1) rows.splice(1, 0, ...rows.splice(test, 1));
}

// Preserve the strongest match, then surface each available kind once.
function compactRank(hits) {
  for (const row of hits) {
    if (row.kind === 'source' && row.path.endsWith('.md')) row.kind = 'doc';
  }
  const seen = new Set();
  const first = [];
  const rest = [];
  for (const row of hits) {
    (seen.has(row.kind) ? rest : first).push(row);
    seen.add(row.kind);
  }
  return first.concat(rest);
}

function capFor(count) {
  if (count <= 5) return 500;
  return count <= 20 ? 1500 : 4000;
}

function cost(page) {
  page.estimatedTokens = 0;
  while (page.estimatedTokens !== estimate(page)) page.estimatedTokens = estimate(page);
  return page;
}

export function context(project, selector, options = {}) {
  if (!selector || selector.length > 160 || /[\x00-\x1f\x7f]/.test(selector) || !selector.trim()) {
    throw new Error('expected a short literal query or file[:line]');
  }
  const { scope, evidence = false, offset = 0, tokens, revision, around = 0, compact = false } = options;
  if (compact && (evidence || around || options.delta)) {
    throw new Error('--compact cannot use --evidence, --around or --delta');
  }
  const suffix = /:(\d+)$/.exec(selector);
  const key = fold(suffix ? selector.slice(0, -suffix[0].length) : selector);
  if (!key || (suffix && !/^[1-9]\d{0,7}$/.test(suffix[1]))) throw new Error('invalid location');
  if (around && !suffix) throw new Error('--around requires a path:line');
  if (offset && !revision) throw new Error('paging requires --revision');
  let hits = [];
  const fingerprint = sources(project, scope, file => {
    const hit = locate(file, key, Number(suffix?.[1]), around);
    if (hit) hits.push(hit);
  });
  rank(hits);
  if (compact) hits = compactRank(hits);
  const cap = tokens ?? (compact ? 256 : capFor(hits.length));
  const query = { selector, scope: scope ?? null, evidence, around, tokens: cap };
  if (compact) query.compact = true;
  const identity = digest(JSON.stringify([1, fingerprint, query]));
  if (revision && revision !== identity) throw new Error('stale revision or different query');
  if (offset < 0 || offset >= Math.max(hits.length, 1)) throw new Error('invalid offset');
  const first = hits[offset]?.owner ?? scope;
  const node = project.nodes.get(first);
  const page = { v: 1, ...query, revision: identity, total: hits.length, offset, next: null,
    mode: compact ? 'compact' : 'lexical', items: [] };
  if (node && !compact) page.focus = { owner: first, uses: node.uses, usedBy: node.usedBy };
  for (let i = offset; i < hits.length; i++) {
    const { path, line, owner, kind, hash, snippet } = hits[i];
    const row = { path, line, owner, kind };
    if (!compact) row.hash = hash;
    if (around) {
      row.start = hits[i].start;
      row.text = hits[i].excerpt;
    } else if (evidence) row.text = snippet;
    page.items.push(row);
    page.next = i + 1 === hits.length ? null : i + 1;
    if (cost(page).estimatedTokens > cap && page.items.length === 1 && page.focus) {
      delete page.focus;
    }
    if (cost(page).estimatedTokens > cap) {
      page.items.pop();
      page.next = i;
      break;
    }
  }
  if ((!page.items.length && page.total) || cost(page).estimatedTokens > cap) {
    throw new Error('raise --tokens to fit a complete result');
  }
  return page;
}

// Positions refer to the preceding full page, never to the index of a private file.
export function delta(page, previous) {
  if (page.compact || previous?.compact || page.mode === 'compact' || previous?.mode === 'compact'
      || previous?.v !== 1 || !Array.isArray(previous.items) || previous.base
      || ['selector', 'scope', 'offset', 'evidence', 'around'].some(key => page[key] !== previous[key])) {
    throw new Error('expected a previous full page for this query');
  }
  const base = digest(JSON.stringify(previous));
  if (base === digest(JSON.stringify(page))) {
    return cost({ v: 1, base, unchanged: true, revision: page.revision });
  }
  const known = new Map(previous.items.map((row, i) => [JSON.stringify(row), i]));
  const items = page.items.map(row => known.get(JSON.stringify(row)) ?? row);
  const patch = cost({ ...page, base, fullTokens: page.estimatedTokens, items });
  return bytes(patch) < bytes(page) ? patch : page;
}

export function previousPage() {
  if (process.stdin.isTTY) throw new Error('pipe a previous page to --delta');
  const data = Buffer.alloc(32 * 1024 + 1);
  let length = 0;
  while (length < data.length) {
    const count = readSync(0, data, length, data.length - length);
    if (!count) break;
    length += count;
  }
  if (length === data.length) throw new Error('previous page too large');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, length)));
}
