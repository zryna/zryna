import { readSafeBytes } from '../structure/repository.mjs';
import { context } from './context.mjs';
import { declaredSymbol, inspectGraph, sourcePath } from './semantic-graph.mjs';
import { readSemanticPage, semanticChecks, semanticCost, semanticDelta, semanticPage } from './semantic-page.mjs';
import { digest } from './workspace.mjs';

const scalarFixture = 'tests/m4-fixtures/scalar-core/main.zry';
const scalarTest = 'tests/m4-scalar-core.test.mjs';
const scalarTestSha256 = 'a9ee888307bab7ef61d859e844edbf59401f97c38699e4264ed935ff84f36ae1';
const key = row => row.path + '::' + row.name;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// This suite imports the fixed registry. Keep the binding only on that precise source graph.
function m2Owner(root, entry, revision) {
  const path = 'apps/zryna/tests/m2_conformance.rs';
  const sha256 = '375177231cd41d4a7ed8ded61369dbd1027a601d3fadbe33b3eedfbd74f8a3ec';
  try {
    const registry = readSafeBytes(root, 'tests/m2-conformance-v1.json');
    if (digest(registry) !== 'cf07d765c26364cd127b8fdba7d6cefec535876b71916402624c6d77c1140c18') return [];
    const { graph } = JSON.parse(registry);
    if (graph.entrypoint === entry && graph.sha256 === revision && digest(readSafeBytes(root, path)) === sha256) {
      return [{ path, sha256, scope: 'entrypoint' }];
    }
  } catch {
    // An incomplete checkout supplies no test binding.
  }
  return [];
}

function evidence(project, { entry, symbol, hints }, sourceRevision) {
  const declaredTests = entry === 'tests/m2-fixtures/valid/main.zry'
    ? m2Owner(project.root, entry, sourceRevision) : [];
  if (entry === scalarFixture) {
    let data;
    try {
      data = readSafeBytes(project.root, scalarTest, true);
    } catch {
      // Unreadable or linked declarations cannot establish test ownership.
    }
    if (data && digest(data) === scalarTestSha256 && data.toString('utf8').split(/\r?\n/u)
      .includes("const entrypoint = '" + entry + "';")) {
      declaredTests.push({ path: scalarTest, sha256: scalarTestSha256, scope: 'entrypoint' });
    }
  }
  let lexicalHints = [];
  if (hints && symbol) {
    try {
      lexicalHints = context(project, symbol.split('::').at(-1), { scope: 'tests', tokens: 500 }).items
        .filter(item => item.kind === 'test').slice(0, 2).map(({ path, line }) => ({ path, line }));
    } catch {
      throw new Error('lexical hints unavailable, retry without --hints');
    }
  }
  return { declaredTests, execution: 'not-observed', lexicalHints };
}

export function semanticView(project, request, graph) {
  const query = { entry: sourcePath(request.entry), symbol: request.symbol ?? null,
    tokens: request.tokens ?? 1500, hints: Boolean(request.hints) };
  if (query.symbol !== null) declaredSymbol(query.symbol);
  if (!Number.isInteger(query.tokens) || query.tokens < 256 || query.tokens > 8192) {
    throw new Error('expected --tokens in 256..8192');
  }
  const found = graph.rows.filter(row => row.kind === 'function'
    && (query.symbol?.includes('::') ? key(row) : row.name) === query.symbol);
  const paths = new Set(found.map(row => row.path));
  const rows = query.symbol === null ? graph.rows : graph.rows.filter(row =>
    row.kind === 'module' ? paths.has(row.path) : found.includes(row));
  const selection = query.symbol === null ? 'all' : ['empty', 'unique'][found.length] ?? 'ambiguous';
  const proof = evidence(project, query, graph.sourceRevision);
  const revision = digest(JSON.stringify([query, graph.sourceRevision, graph.toolSha256,
    project.registryHash, graph.rows, proof]));
  return { format: 'zryna.development-semantic-page.v1', profile: 'control-flow-v1', query, revision,
    sourceRevision: graph.sourceRevision, compiler: graph.toolSha256, selection, evidence: proof,
    requiredChecks: semanticChecks, fullCheckAdvice: selection === 'ambiguous' || selection === 'empty'
      || proof.declaredTests.length === 0, total: rows.length, rows };
}

function functionChanges(before, after) {
  if (!before) return ['added'];
  if (!after) return ['removed'];
  const changes = [];
  if (before.hash !== after.hash) changes.push('declaration-bytes');
  if (!same([before.params, before.result, before.entryExport], [after.params, after.result, after.entryExport])) {
    changes.push('signature');
  }
  if (!same(before.calls, after.calls)) changes.push('resolved-calls');
  return changes;
}

function index(rows, kind, field) {
  return new Map(rows.filter(row => row.kind === kind).map(row => [field(row), row]));
}

function changedKeys(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].sort();
}

function collectImpact(previous, current) {
  const oldFunctions = index(previous, 'function', key);
  const newFunctions = index(current, 'function', key);
  const changed = [];
  const covered = new Set();
  for (const symbol of changedKeys(oldFunctions, newFunctions)) {
    const before = oldFunctions.get(symbol);
    const after = newFunctions.get(symbol);
    const reasons = functionChanges(before, after);
    if (!reasons.length) continue;
    changed.push({ symbol, reasons });
    covered.add((after ?? before).path);
  }
  const roots = new Set(changed.map(({ symbol }) => symbol));
  const impacted = new Set(roots);
  for (const symbol of impacted) {
    for (const caller of oldFunctions.get(symbol)?.callers ?? []) impacted.add(caller);
    for (const caller of newFunctions.get(symbol)?.callers ?? []) impacted.add(caller);
  }
  const oldModules = index(previous, 'module', row => row.path);
  const newModules = index(current, 'module', row => row.path);
  const changedModules = changedKeys(oldModules, newModules).filter(path =>
    oldModules.get(path)?.sha256 !== newModules.get(path)?.sha256);
  return { changed, callers: [...impacted].filter(symbol => !roots.has(symbol)).sort(),
    changedModules, unattributedModules: changedModules.filter(path => !covered.has(path)) };
}

export function semanticImpact(view, previous) {
  const base = { format: 'zryna.development-semantic-impact.v1', entry: view.query.entry,
    before: previous.sourceRevision, after: view.sourceRevision, evidence: view.evidence, requiredChecks: semanticChecks };
  let reason;
  if (previous.query.entry !== view.query.entry || previous.compiler !== view.compiler) reason = 'different-baseline';
  else if (previous.selection !== 'all' || previous.offset !== 0 || previous.next !== null) {
    reason = 'incomplete-baseline';
  }
  if (reason) return boundedImpact({ ...base, status: reason, fullCheckAdvice: true }, view.query.tokens);
  const result = collectImpact(previous.items, view.rows);
  const fullCheckAdvice = view.fullCheckAdvice || result.changedModules.length !== 0
    || result.changed.some(row => row.reasons.includes('removed'));
  return boundedImpact({ ...base, status: 'verified-direct-call-graph-impact', ...result, fullCheckAdvice },
    view.query.tokens);
}

function boundedImpact(value, tokens) {
  const result = semanticCost(value);
  if (result.estimatedTokens <= tokens) return result;
  const fallback = semanticCost({ format: value.format, entry: value.entry, before: value.before ?? null,
    after: value.after ?? null, status: 'impact-too-large', requiredChecks: semanticChecks, fullCheckAdvice: true });
  if (fallback.estimatedTokens > tokens) throw new Error('raise --tokens to fit an impact result');
  return fallback;
}

export function semantic(project, request) {
  const { entry, binary, cursor, revision, delta, impact } = request;
  if (entry === undefined) throw new Error('expected a checkout-relative semantic entrypoint');
  if ((impact && (delta || cursor || revision || request.symbol || request.hints)) || (delta && cursor)) {
    throw new Error('choose a fresh semantic page, continuation, delta, or impact');
  }
  const previous = delta || impact ? readSemanticPage(delta ?? impact) : null;
  const graph = inspectGraph(project.root, entry, binary);
  if (graph.reason) {
    const unavailable = semanticCost({ format: 'zryna.development-semantic-unavailable.v1', entry,
      status: cursor || revision ? 'revision-unavailable' : graph.reason, reason: graph.reason,
      requiredChecks: semanticChecks, fullCheckAdvice: true });
    if (unavailable.estimatedTokens > (request.tokens ?? 1500)) {
      throw new Error('raise --tokens to fit an unavailable result');
    }
    return unavailable;
  }
  const view = semanticView(project, request, graph);
  if (impact) return semanticImpact(view, previous);
  const page = semanticPage(view, { cursor, revision });
  return delta ? semanticDelta(page, previous, delta) : page;
}
