import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectGraph, verifiedRows } from '../scripts/dev/semantic-graph.mjs';
import { applySemanticDelta, semanticDelta, semanticPage } from '../scripts/dev/semantic-page.mjs';
import { semanticImpact, semanticView } from '../scripts/dev/semantic.mjs';
import { digest } from '../scripts/dev/workspace.mjs';

const entry = 'tests/m4-fixtures/scalar-core/main.zry';
const choose = 'tests/m4-fixtures/scalar-core/modules/choose.zry';
const arithmetic = 'tests/m4-fixtures/scalar-core/modules/support/arithmetic.zry';
const ownerTest = 'tests/m4-scalar-core.test.mjs';
const wire = value => Buffer.from(JSON.stringify(value) + '\n');
const coverage = ['preflight', 'm0', 'applicable hosted checks'];

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'semantic-page-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  return { project: { root, registryHash: '1'.repeat(64) }, put };
}

function fixture(t) {
  const { project, put } = temporary(t);
  let moduleText = 'export function resolve(): i32 { return 1; }\n';
  const entryText = 'import { resolve as projected } from "./modules/choose.zry";\n'
    + 'export function resolve(): i32 { return projected(); }\n'
    + Array.from({ length: 9 }, (_, i) => `function extra${i}(): i32 { return ${i}; }\n`).join('');
  let functions = [{ id: [0, 0], name: 'resolve', span: [entryText.indexOf('export'), entryText.indexOf('}\n') + 1],
    params: [], result: 'i32', entryExport: true, calls: [[1, 0]], callers: [] },
  { id: [1, 0], name: 'resolve', span: [0, moduleText.length - 1],
    params: [], result: 'i32', entryExport: false, calls: [], callers: [[0, 0]] }];
  for (let index = 0; index < 9; index++) {
    const start = entryText.indexOf('function extra' + index);
    functions.push({ id: [0, index + 1], name: 'extra' + index, span: [start, entryText.indexOf('}\n', start) + 1],
      params: [], result: 'i32', entryExport: false, calls: [], callers: [] });
  }
  put(entry, entryText);
  put(choose, moduleText);
  put(ownerTest, readFileSync(new URL('../' + ownerTest, import.meta.url)));
  const graph = () => ({
    format: 'zryna.semantic-context.v1', profile: 'control-flow-v1', revision: digest(entryText + moduleText + JSON.stringify(functions)),
    entry, focus: null, modules: [entry, choose].map((path, id) => ({
      id, path, sha256: digest(id ? moduleText : entryText),
    })), functions,
  });
  const current = () => ({ ...verifiedRows(project.root, entry, wire(graph())), toolSha256: '2'.repeat(64) });
  const view = options => semanticView(project, { entry, ...options }, current());
  return { project, put, graph, view, current,
    change: text => { moduleText = text; put(choose, text); },
    deleteFunction: () => { functions = functions.filter(row => row.name !== 'extra8'); } };
}

test('validated facts resolve a declaration alias and report ambiguity and empty matches', t => {
  const { view } = fixture(t);
  const declaration = semanticPage(view({ symbol: entry + '::resolve' }));
  assert.equal(declaration.selection, 'unique');
  const selected = declaration.items.find(row => row.kind === 'function');
  assert.deepEqual(selected.calls, [choose + '::resolve']);
  assert(!JSON.stringify(declaration).includes('projected'));
  const ambiguous = semanticPage(view({ symbol: 'resolve' }));
  assert.equal(ambiguous.selection, 'ambiguous');
  assert(ambiguous.fullCheckAdvice);
  assert.deepEqual(ambiguous.requiredChecks, coverage);
  const empty = semanticPage(view({ symbol: 'unknown' }));
  assert.equal(empty.selection, 'empty');
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.next, null);
  assert.equal(empty.evidence.execution, 'not-observed');
  assert.deepEqual(empty.evidence.declaredTests.map(({ path }) => path), [ownerTest]);
});

test('pages reassemble exactly and stale, modified and forged interior cursors reject', t => {
  const { view, change } = fixture(t);
  const complete = semanticPage(view({ tokens: 8192 }));
  const scoped = view({ tokens: 480 });
  const initial = semanticPage(scoped);
  assert(initial.items.length > 1 && initial.next);
  assert(initial.fullCheckAdvice);
  const rows = [];
  for (let page = initial; ; ) {
    assert(page.estimatedTokens <= 480);
    assert.equal(Math.ceil((Buffer.byteLength(JSON.stringify(page)) + 1) / 3), page.estimatedTokens);
    rows.push(...page.items);
    if (!page.next) break;
    page = semanticPage(scoped, { cursor: page.next, revision: initial.revision });
  }
  assert.deepEqual(rows, complete.items);
  assert.deepEqual(semanticPage(scoped), initial);
  assert.throws(() => semanticPage(scoped, { cursor: initial.next + '0' }), /cursor/);
  const forged = '1.' + digest(JSON.stringify([initial.revision, 1, initial.format]));
  assert.throws(() => semanticPage(scoped, { cursor: forged }), /page boundary/);
  change('export function resolve(): i32 { return 2; }\n');
  assert.throws(() => semanticPage(view({ tokens: 480 }), { cursor: initial.next }), /stale/);
});

test('budget edges remain whole and increasing the budget admits a complete result', t => {
  const { view } = fixture(t);
  assert.throws(() => semanticPage(view({ symbol: 'unknown', tokens: 256 })), /raise --tokens/);
  const empty = semanticPage(view({ symbol: 'unknown', tokens: 480 }));
  assert(empty.estimatedTokens <= 480);
  const at = semanticPage(view({ symbol: 'resolve', tokens: 8192 }));
  assert(at.estimatedTokens < 8192);
  const firstBudget = Array.from({ length: 200 }, (_, i) => 256 + i).find(tokens => {
    try { semanticPage(view({ tokens })); return true; } catch { return false; }
  });
  assert(firstBudget > 256, firstBudget);
  assert.throws(() => semanticPage(view({ tokens: firstBudget - 1 })), /raise --tokens/);
  assert(semanticPage(view({ tokens: firstBudget })).items.length > 0);
});

test('unchanged and changed deltas reproduce exact fresh output and reject tampering', t => {
  const { change, view } = fixture(t);
  const before = semanticPage(view({ tokens: 8192 }));
  const unchanged = semanticDelta(before, before, before.digest);
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(applySemanticDelta(before, unchanged, before.digest), before);
  change('export function resolve(): i32 { return 2; }\n');
  const after = semanticPage(view({ tokens: 8192 }));
  const delta = semanticDelta(after, before, before.digest);
  assert.equal(delta.base, before.digest);
  assert(Buffer.byteLength(JSON.stringify(delta)) < Buffer.byteLength(JSON.stringify(after)));
  assert.equal(JSON.stringify(applySemanticDelta(before, delta, before.digest)), JSON.stringify(after));
  assert.throws(() => semanticDelta(after, { ...before, total: 0 }, before.digest), /intact/);
  assert.throws(() => applySemanticDelta(before, { ...delta, base: '0'.repeat(64) }, before.digest), /invalid/);
  assert.throws(() => applySemanticDelta(before, { ...delta, items: [-1] }, before.digest), /invalid/);
  assert.throws(() => semanticDelta(semanticPage(view({ symbol: 'resolve' })), before, before.digest), /different query/);
});

test('impact retains old and new call consumers and treats partial evidence conservatively', t => {
  const { view, change, deleteFunction } = fixture(t);
  const before = semanticPage(view({ tokens: 8192 }));
  const partial = semanticPage(view({ tokens: 480 }));
  change('export function resolve(): i32 { return 2; }\n');
  deleteFunction();
  const after = view({ tokens: 8192 });
  const impact = semanticImpact(after, before);
  assert(impact.changed.some(row => row.symbol === choose + '::resolve' && row.reasons.includes('declaration-bytes')));
  assert(impact.changed.some(row => row.symbol === entry + '::extra8' && row.reasons.includes('removed')));
  assert.deepEqual(impact.callers, [entry + '::resolve']);
  assert(impact.fullCheckAdvice);
  assert.equal(semanticImpact(after, partial).status, 'incomplete-baseline');
  assert(semanticImpact(after, partial).fullCheckAdvice);
});

test('module-only changes and unknown ownership keep full-check advice', t => {
  const { view, change, project, graph } = fixture(t);
  const before = semanticPage(view({ tokens: 8192 }));
  change('export function resolve(): i32 { return 1; }\n// outside the verified declaration\n');
  const actual = graph();
  actual.functions.find(item => item.id[0] === 1).span = [0, 44];
  const current = { ...verifiedRows(project.root, entry, wire(actual)), toolSha256: before.compiler };
  const impact = semanticImpact(semanticView(project, { entry, tokens: 8192 }, current), before);
  assert.deepEqual(impact.unattributedModules, [choose]);
  assert(impact.fullCheckAdvice);
  const original = readFileSync(join(project.root, ownerTest), 'utf8');
  change('export function resolve(): i32 { return 1; }\n');
  writeFileSync(join(project.root, ownerTest), original.replace(entry, arithmetic));
  let unknown = semanticPage(view({ tokens: 8192 }));
  assert.deepEqual(unknown.evidence.declaredTests, []);
  assert(unknown.fullCheckAdvice);
  rmSync(join(project.root, ownerTest));
  unknown = semanticPage(view({ tokens: 8192 }));
  assert.deepEqual(unknown.evidence.declaredTests, []);
  assert(unknown.fullCheckAdvice);
});

test('compiler graph rejects unexpected modules, bytes, aliases, exports and unpaired edges', t => {
  const { project, graph, put } = fixture(t);
  for (const mutate of [
    value => { value.modules[1].path = '../secret.zry'; },
    value => { value.functions[0].calls = [[8, 0]]; },
    value => { value.functions[0].calls.push(value.functions[0].calls[0]); },
    value => { value.functions[0].span = [-1, 8]; },
    value => { value.functions[1].entryExport = true; },
    value => { value.functions[1].callers = []; },
    value => { value.focus = [0, 0]; },
  ]) {
    const value = structuredClone(graph());
    mutate(value);
    assert.throws(() => verifiedRows(project.root, entry, wire(value)));
  }
  assert.throws(() => verifiedRows(project.root, entry, Buffer.alloc(65_537)), /semantic graph/);
  assert.throws(() => verifiedRows(project.root, entry,
    Buffer.from(wire(graph()).toString().replace('"focus":null', '"focus":null,"focus":null'))), /semantic graph/);
  put(choose, 'different file');
  assert.throws(() => verifiedRows(project.root, entry, wire(graph())), /semantic graph/);
});

test('queries spawn only the explicitly selected executable and use bounded argv and environment', t => {
  const { project, graph } = fixture(t);
  const result = inspectGraph(project.root, entry, process.execPath, (file, args, options) => {
    assert.equal(file, process.execPath);
    assert.equal(options.cwd, project.root);
    assert.deepEqual(args, [entry, '--max-bytes', '65536']);
    assert.equal(options.shell, false);
    assert.equal(options.timeout, 30_000);
    assert.equal(options.maxBuffer, 65_536);
    assert(Object.keys(options.env).every(key => key === 'SystemRoot'));
    return { status: 0, stdout: wire(graph()), stderr: Buffer.alloc(0) };
  });
  assert.equal(result.rows.length, 13);
  assert.throws(() => inspectGraph(project.root, entry, 'semantic_context'), /--binary/);
  assert.throws(() => inspectGraph(project.root, '../private.zry', process.execPath), /path/);
});

const binary = process.env.ZRYNA_SEMANTIC_EXAMPLE;
test('prebuilt example resolves aliases and measures exact cold, repeat, and edited wire costs',
  { skip: !binary }, t => {
    const { project, put } = temporary(t);
    for (const path of [entry, choose, arithmetic, ownerTest]) {
      put(path, readFileSync(new URL('../' + path, import.meta.url)));
    }
    const measure = () => semanticView(project, { entry, tokens: 8192 },
      inspectGraph(project.root, entry, binary));
    const before = semanticPage(measure());
    const repeated = semanticDelta(semanticPage(measure()), before, before.digest);
    assert.equal(repeated.unchanged, true);
    assert.deepEqual(before.items.find(row => row.kind === 'function'
      && row.path === entry && row.name === 'add_i32').calls, [choose + '::add_i32']);
    const real = readFileSync(join(project.root, entry), 'utf8');
    put(entry, real.replace('add_i32 as core_add_i32, min_i32 as core_min_i32',
      'min_i32 as core_add_i32, add_i32 as core_min_i32'));
    const recalculated = measure();
    const after = semanticPage(recalculated);
    const edited = semanticDelta(after, before, before.digest);
    assert.equal(JSON.stringify(applySemanticDelta(before, edited, before.digest)), JSON.stringify(after));
    const impact = semanticImpact(recalculated, before);
    assert(impact.changed.some(row => row.symbol === entry + '::add_i32' && row.reasons.includes('resolved-calls')));
    put(entry, readFileSync(join(project.root, entry), 'utf8').replace(/\nexport function score\(\): i32 \{[^}]*\}\n/u, '\n'));
    const deleted = measure();
    const deletion = semanticImpact(deleted, after);
    assert(deletion.changed.some(row => row.symbol === entry + '::score' && row.reasons.includes('removed')));
    assert(deletion.fullCheckAdvice);
    const metrics = Object.fromEntries(Object.entries({ cold: before, repeated, freshEdited: after, deltaEdited: edited })
      .map(([label, item]) => [label, { bytes: Buffer.byteLength(JSON.stringify(item)) + 1, estimatedTokens: item.estimatedTokens }]));
    t.diagnostic(JSON.stringify(metrics));
  });

test('checkout CLI returns bounded newline-terminated pages and verifies supplied prior bytes',
  { skip: !binary }, () => {
    const client = fileURLToPath(new URL('../scripts/dev.mjs', import.meta.url));
    const invoke = (options, input) => spawnSync(process.execPath,
      [client, 'semantic', entry, '--binary', binary, ...options], { input, windowsHide: true, timeout: 15_000 });
    const cold = invoke(['--tokens', '8192']);
    assert.equal(cold.status, 0, cold.stderr.toString());
    const before = JSON.parse(cold.stdout);
    assert.equal(cold.stdout.at(-1), 10);
    assert.equal(before.estimatedTokens, Math.ceil(cold.stdout.length / 3));
    assert(!cold.stdout.toString().includes(binary));
    const repeated = invoke(['--tokens', '8192', '--delta', before.digest], cold.stdout);
    assert.equal(repeated.status, 0, repeated.stderr.toString());
    assert.deepEqual(applySemanticDelta(before, JSON.parse(repeated.stdout), before.digest), before);
    const corrupted = invoke(['--delta', before.digest], wire({ ...before, selection: 'empty' }));
    assert.equal(corrupted.status, 2);
    assert.equal(corrupted.stdout.length, 0);
    assert(!corrupted.stderr.toString().includes(binary));
    const invalid = invoke(['--symbol', 'C:/private/secret.zry::example']);
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout.length, 0);
    assert(!invalid.stderr.toString().includes('private/secret'));
    const unavailable = spawnSync(process.execPath,
      [client, 'semantic', 'tests/no-such-entry.zry', '--binary', binary, '--tokens', '256'],
      { windowsHide: true, timeout: 15_000 });
    assert.equal(unavailable.status, 0, unavailable.stderr.toString());
    assert(JSON.parse(unavailable.stdout).fullCheckAdvice);
    assert(unavailable.stdout.length <= 256 * 3);
  });

test('registered M2 test ownership requires the reviewed graph and exact local owner', t => {
  const { project, put } = temporary(t);
  const oracle = 'tests/m2-conformance-v1.json';
  const testFile = 'apps/zryna/tests/m2_conformance.rs';
  const bytes = path => readFileSync(new URL('../' + path, import.meta.url));
  const { graph } = JSON.parse(bytes(oracle));
  const view = () => semanticView(project, { entry: graph.entrypoint, tokens: 8192 },
    { rows: [], sourceRevision: graph.sha256, toolSha256: '1'.repeat(64) });
  put(oracle, bytes(oracle));
  put(testFile, bytes(testFile));
  const page = semanticPage(view());
  assert.deepEqual(page.evidence.declaredTests.map(row => row.path), [testFile]);
  const repeat = semanticDelta(page, page, page.digest);
  assert.deepEqual(applySemanticDelta(page, repeat, page.digest), page);
  put(testFile, 'changed');
  assert(view().fullCheckAdvice);
  put(testFile, bytes(testFile));
  graph.sha256 = '0'.repeat(64);
  assert(view().fullCheckAdvice);
});
