import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { affected, graph, impact, workspace } from '../scripts/dev/workspace.mjs';
import { contract } from '../scripts/dev/contract.mjs';
import { context, delta } from '../scripts/dev/context.mjs';

const member = (id, ...dependencies) => ({ id, root: 'crates/' + id, dependencies });
const registry = (...members) => JSON.stringify({ version: 1, members });
const text = registry(member('a'), member('b', 'a'), member('c', 'a', 'b'));
const measure = value => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'context-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, content) => writeFileSync(join(root, file), content);
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '--quiet');
  for (const name of ['crates/a/src', 'crates/a/tests', 'crates/b/src', 'scripts']) {
    mkdirSync(join(root, name), { recursive: true });
  }
  put('zryna.workspace.json', text);
  put('crates/a/src/main.rs', 'fn update() {\n    dispatch();\n}\n');
  put('crates/a/tests/test.rs', 'fn check() { update(); }\n');
  put('crates/b/src/main.rs', 'fn hidden() { update(); }\n');
  put('scripts/show.mjs', 'export function show() {}\n');
  for (let i = 0; i < 7; i++) put('crates/a/src/x' + i + '.rs', '// नमस्ते\nupdate();\n');
  git('add', '--all');
  put('crates/a/src/private.rs', 'fn update() {}');
  return { project: workspace(root), put, git };
}

test('registered graph has bounded, deterministic forward and reverse paths', () => {
  const nodes = graph(text);
  assert.deepEqual(nodes.get('b'), { root: 'crates/b', uses: ['a'], usedBy: ['c'] });
  assert.deepEqual(affected(nodes, ['a']), ['a', 'b', 'c']);
  assert.deepEqual(affected(nodes, ['b']), ['b', 'c']);
  assert.throws(() => graph(registry(member('a', 'a'))), /cyclic/);
  assert.throws(() => graph(registry(member('a', 'b'))), /unknown/);
  assert.throws(() => graph(registry(member('a'), member('a'))), /invalid/);
  assert.throws(() => graph(registry(member('a'), member('b', 'a', 'a'))), /invalid/);
  assert.throws(() => graph(registry(member('../a'))), /invalid/);
  assert.throws(() => graph(registry({ ...member('a'), root: 'scripts/a' })), /invalid/);
});

test('impact follows transitive consumers and falls back for nonmembers', t => {
  const { project } = fixture(t);
  const plan = impact(project, 'crates/a/src/main.rs');
  assert.deepEqual(plan.owners, ['a']);
  assert.deepEqual(plan.affected, ['a', 'b', 'c']);
  assert(plan.lanes.includes('m4'));
  assert.deepEqual(plan.suggested, ['node scripts/dev.mjs check a']);
  assert.equal(impact(project, 'scripts/show.mjs').coverage, 'unresolved');
  assert.equal(impact(project, 'a').affected.length, 3);
  assert.throws(() => impact(project, '../private.rs'));
  assert.throws(() => impact(project, undefined, '--all'));
});

test('impact keeps staged changes even when the working edit undoes them', t => {
  const { project, put, git } = fixture(t);
  const base = git('write-tree').toString().trim();
  put('crates/b/src/main.rs', 'fn edited() {}\n');
  git('add', 'crates/b/src/main.rs');
  put('crates/b/src/main.rs', 'fn hidden() { update(); }\n');
  const plan = impact(project, undefined, base);
  assert.deepEqual(plan.owners, ['a', 'b']);
  assert.equal(plan.files, 2);
});

test('scoped pages include a test, stable locations, live bytes and a bounded total', t => {
  const { project, put } = fixture(t);
  const options = { scope: 'a', tokens: 500, evidence: true };
  const first = context(project, 'update', options);
  assert.equal(first.total, 9);
  assert.equal(first.items[0].path, 'crates/a/src/main.rs');
  assert.equal(first.items[1].kind, 'test');
  assert.deepEqual(first.focus.usedBy, ['b', 'c']);
  const locations = [];
  for (let page = first; ; ) {
    assert.equal(page.estimatedTokens, measure(page));
    assert(page.estimatedTokens <= options.tokens);
    locations.push(...page.items.map(i => i.path));
    if (page.next === null) break;
    page = context(project, 'update', { ...options, offset: page.next, revision: first.revision });
  }
  assert.equal(new Set(locations).size, 9);
  assert.equal(locations.length, 9);
  assert.throws(() => context(project, 'update', { ...options, offset: 1 }), /revision/);
  assert.throws(() => context(project, 'dispatch', { ...options, revision: first.revision }), /stale/);
  assert.deepEqual(context(project, 'update', options), first);
  put('crates/a/src/main.rs', 'fn updated() {}');
  assert.throws(() => context(project, 'update', { ...options, revision: first.revision }), /stale/);
  assert.equal(context(project, 'update', options).total, 8);
});

test('compact pages prioritize source, test and documentation within the default budget', t => {
  const { project, put, git } = fixture(t);
  put('crates/a/guide.md', '# Guide\nUse update here.\n');
  git('add', 'crates/a/guide.md');
  const options = { scope: 'a', compact: true };
  const first = context(project, 'update', options);
  assert.equal(first.v, 1);
  assert.equal(first.mode, 'compact');
  assert.equal(first.tokens, 256);
  assert.equal(first.total, 10);
  assert(first.next > 0);
  assert.deepEqual(first.items.slice(0, 3).sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'crates/a/guide.md', line: 2, kind: 'doc', owner: 'a' },
    { path: 'crates/a/src/main.rs', line: 1, kind: 'source', owner: 'a' },
    { path: 'crates/a/tests/test.rs', line: 1, kind: 'test', owner: 'a' },
  ]);

  const locations = [];
  for (let page = first; ; ) {
    assert.equal(page.offset, locations.length);
    assert.equal(page.revision, first.revision);
    assert.equal(page.estimatedTokens, measure(page));
    assert(page.estimatedTokens <= 256);
    for (const row of page.items) {
      assert.deepEqual(Object.keys(row).sort(), ['kind', 'line', 'owner', 'path']);
      locations.push(row.path);
    }
    if (page.next === null) break;
    assert(page.next > page.offset);
    page = context(project, 'update', { ...options, offset: page.next, revision: first.revision });
  }
  assert.equal(new Set(locations).size, first.total);
  const full = context(project, 'update', { scope: 'a' });
  assert.equal(full.mode, 'lexical');
  assert.deepEqual(locations.sort(), full.items.map(row => row.path).sort());
});

test('compact pages require matching revisions and reject evidence, excerpts and delta', t => {
  const { project, put } = fixture(t);
  const options = { scope: 'a', compact: true };
  const first = context(project, 'update', options);
  const full = context(project, 'update', { scope: 'a', tokens: first.tokens });
  assert.throws(() => context(project, 'update', { ...options, offset: first.next }), /revision/);
  const next = { ...options, offset: first.next, revision: first.revision };
  assert.throws(() => context(project, 'dispatch', next), /stale/);
  assert.throws(() => context(project, 'update', { ...next, compact: false, tokens: first.tokens }), /stale/);
  assert.throws(() => context(project, 'update', { ...options, evidence: true }), /compact/);
  assert.throws(() => context(project, 'crates/a/src/main.rs:2', { ...options, around: 1 }), /compact/);
  assert.throws(() => delta(first, first), /full page/);
  assert.throws(() => delta(first, full), /full page/);
  assert.throws(() => delta(full, first), /full page/);
  put('crates/a/src/main.rs', '\nfn update() {}\n');
  assert.throws(() => context(project, 'update', next), /stale/);
});

test('byte-only changes invalidate the result even with identical displayed text', t => {
  const { project, put } = fixture(t);
  const options = { scope: 'scripts', evidence: true };
  const first = context(project, 'show', options);
  put('scripts/show.mjs', '\uFEFFexport function show() {}\n');
  const next = context(project, 'show', options);
  assert.equal(first.items[0].text, next.items[0].text);
  assert.notEqual(first.items[0].hash, next.items[0].hash);
  assert.notEqual(first.revision, next.revision);
});

test('literal matches, file ranges, Unicode and unknown scopes', t => {
  const { project, put } = fixture(t);
  put('scripts/show.mjs', '/* İ */ show();');
  const page = context(project, 'crates/a/src/main.rs:2', { around: 1 });
  assert.equal(page.items[0].text, 'fn update() {\n    dispatch();\n}');
  assert.equal(page.items[0].start, 1);
  assert.equal(context(project, 'show', { scope: 'scripts' }).total, 1);
  assert.equal(context(project, 'updat').total, 0);
  const multi = context(project, 'नमस्ते', { tokens: 256, evidence: true });
  assert.equal(multi.total, 7);
  assert(measure(multi) <= 256);
  assert.equal(context(project, '.*').total, 0);
  assert.throws(() => context(project, 'crates/a/src/main.rs:999'), /outside/);
  assert.throws(() => context(project, 'x', { scope: 'missing' }), /scope/);
  assert.throws(() => context(project, 'x', { scope: '../private' }));
});

test('changes omit retained rows and reconstruct a different full page', t => {
  const { project, put } = fixture(t);
  const first = context(project, 'update');
  const same = delta(first, first);
  assert.equal(same.unchanged, true);
  assert.equal(same.estimatedTokens, measure(same));
  put('crates/a/src/main.rs', '\nfn update() {}');
  const next = context(project, 'update');
  const patch = delta(next, first);
  assert(patch.base);
  assert.equal(patch.estimatedTokens, measure(patch));
  assert(measure(patch) < measure(next));
  const { base, fullTokens, ...rebuilt } = patch;
  rebuilt.items = patch.items.map(i => typeof i === 'number' ? first.items[i] : i);
  rebuilt.estimatedTokens = fullTokens;
  assert.deepEqual(rebuilt, next);
  assert.throws(() => delta(next, patch), /full page/);
  assert.throws(() => delta(context(project, 'dispatch'), first), /full page/);
});

test('large Rust tests fit per-file bounds, oversized input and links reject', t => {
  const { project, put } = fixture(t);
  put('crates/a/tests/test.rs', ' '.repeat(430426) + '\nfn big_case() {}\n');
  assert.equal(context(project, 'big_case').items[0].line, 2);
  put('crates/a/tests/test.rs', 'x'.repeat(2 ** 21 + 1));
  assert.throws(() => context(project, 'test'), /budget/);
  if (process.platform !== 'win32') {
    const path = join(project.root, 'crates/a/tests/test.rs');
    rmSync(path);
    symlinkSync('../src/private.rs', path);
    assert.throws(() => context(project, 'test'), /symlink/);
  }
});

test('contract navigation is bounded and cannot qualify declared coverage', () => {
  const page = key => {
    const result = contract(join(import.meta.dirname, '..'), key);
    assert.equal(result.closureStatus, 'blocked');
    assert.equal(result.proofQualified, false);
    assert(measure(result) <= 256);
    return result;
  };
  const { ids } = page();
  assert.equal(ids.length, 25);
  for (const id of ids) {
    const row = page(id);
    assert(row.proposedRule && row.docs.length && row.owners.length);
  }
  const id = 'm2-control-flow-modules';
  assert(page('scripts/run-m2-conformance.mjs').ids.includes(id));
  assert(page('tests/m2-conformance-v1.json').ids.includes(id));
  assert(page('docs/CLI.md').ids.length > 1);
  assert.throws(() => page('../docs/CLI.md'), /unknown contract/);
});

test('contract proof pages cover every pinned reference in order within the wire budget', () => {
  const root = join(import.meta.dirname, '..');
  const { rows } = JSON.parse(readFileSync(join(root, 'tests/stability-contract-coverage-v2.json')));
  for (const row of rows) {
    const source = { inputs: row.fixture_or_proof_inputs, owners: row.existing_proof_owners };
    const seen = new Set();
    let offset = 0;
    do {
      const page = contract(root, row.id, offset);
      assert.equal(page.proofQualified, false);
      assert.equal(page.closureStatus, 'blocked');
      assert.equal(page.offset, seen.size);
      assert(page.items.length && Buffer.byteLength(JSON.stringify(page)) + 1 <= 768);
      for (const [path, text] of page.items) {
        assert(!seen.has(path));
        assert.equal(typeof text, 'string');
        assert.equal(path.split('.').reduce((value, part) => value[part], source), text);
        seen.add(path);
      }
      offset = page.next;
    } while (offset !== null);
    const count = item => typeof item === 'string' ? 1 :
      Object.values(item).reduce((total, value) => total + count(value), 0);
    assert.equal(seen.size, count(source));
  }
  assert.throws(() => contract(root, 'docs/CLI.md', 0), /reviewed rule ID/);
  assert.throws(() => contract(root, rows[0].id, 9999), /unknown proof offset/);
});

test('invalid contract inventory reveals neither local paths nor malformed content', t => {
  const root = mkdtempSync(join(tmpdir(), 'contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tests'));
  const reject = () => assert.throws(() => contract(root), { message: 'reviewed contract inventory unavailable' });
  reject();
  writeFileSync(join(root, 'tests/stability-contract-coverage-v2.json'), 'private-sample');
  reject();
});
