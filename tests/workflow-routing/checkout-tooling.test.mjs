import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import {
  CONTRACT_LANES, classifyGitDiff, classifyWorkflowPaths,
} from '../../scripts/classify-workflow-paths.mjs';

const checkoutPaths = [
  'scripts/dev.mjs',
  'scripts/dev/check.mjs',
  'scripts/dev/ci.mjs',
  'scripts/dev/context.mjs',
  'scripts/dev/semantic-graph.mjs',
  'scripts/dev/semantic-page.mjs',
  'scripts/dev/semantic.mjs',
  'scripts/dev/workspace.mjs',
  'tests/development-checks.test.mjs',
  'tests/development-context.test.mjs',
  'tests/development-semantic.test.mjs',
];
const docs = ['docs/DEVELOPMENT_CONTEXT.md', 'docs/SEMANTIC_PROFILES.md', 'docs/SEMANTIC_QUERIES.md'];
const all = Object.fromEntries(CONTRACT_LANES.map((lane) => [lane, true]));
const none = Object.fromEntries(CONTRACT_LANES.map((lane) => [lane, false]));
const reviewedSuites = [
  ['tests/development-checks.test.mjs', 'ac01db17036ef41746cbb4d80600f23e93ac2f82'],
  ['tests/development-context.test.mjs', '42f4f2a179ea8c6978003391a528e6303dd7feeb'],
  ['tests/development-semantic.test.mjs', '1dacbe7ab684935d9eea01aeff2aaaffbca088c9'],
];
const encode = (rows) => Buffer.from(rows.length ? rows.join('\0') + '\0' : '');
const id = '3'.repeat(40), zero = '0'.repeat(40);

test('a path-only preview cannot authorize the narrow route', () => {
  for (const path of checkoutPaths) assert.deepEqual(classifyWorkflowPaths([path]), all, path);
  const scopedSemanticChange = [
    'scripts/dev.mjs', 'scripts/dev/semantic-graph.mjs', 'scripts/dev/semantic-page.mjs',
    'scripts/dev/semantic.mjs', 'tests/development-semantic.test.mjs', ...docs,
  ];
  assert.deepEqual(classifyWorkflowPaths(scopedSemanticChange), all);
  assert.deepEqual(classifyWorkflowPaths(scopedSemanticChange, { full: true }), all);

  for (const other of [
    'scripts/dev/new-feature.mjs', 'tests/development-new-feature.test.mjs',
    'scripts/dev/SEMANTIC.mjs', 'scripts/dev/semantic.mjs\n',
    'crates/zryna-driver/examples/semantic_context.rs', 'tests/m4-fixtures/scalar-core/main.zry',
    'scripts/distribution-release/validate.mjs', 'package.json', '.github/workflows/ci.yml',
    'docs/UNRELATED.md', 'scripts/stability-gates/release-build-input.mjs',
  ]) {
    assert.deepEqual(classifyWorkflowPaths([other, ...scopedSemanticChange]), all, other);
    assert.deepEqual(classifyWorkflowPaths([...scopedSemanticChange, other]), all, other);
  }
});

test('a narrow Git diff requires exact regular raw changes and reviewed tree entries', () => {
  const base = 'a'.repeat(40), head = 'b'.repeat(40);
  const paths = ['scripts/dev/semantic.mjs', 'docs/SEMANTIC_QUERIES.md'];
  const scoped = encode(paths);
  const modify = `:100644 100644 ${id} ${head} M`;
  const add = `:000000 100644 ${zero} ${id} A`;
  const rows = [modify, paths[0], add, paths[1]];
  const suites = reviewedSuites.map(([path, blob]) => `100644 blob ${blob}\t${path}`);
  const report = (stdout) => ({ status: 0, stdout });
  function run(stdout, ancestry = report(Buffer.alloc(0)), raw = encode(rows), tree = encode(suites)) {
    const calls = [];
    const result = classifyGitDiff(base, head, (executable, args, options) => {
      assert.equal(executable, 'git');
      assert.equal(options.shell, false);
      calls.push(args);
      if (args[1] === '--name-only') return report(stdout);
      if (args[1] === '--raw') return report(raw);
      if (args[0] === 'ls-tree') return report(tree);
      return ancestry;
    });
    return { result, calls };
  }
  const diff = ['diff', '--name-only', '--no-renames', '-z', base, head];
  const isAncestor = ['merge-base', '--is-ancestor', base, head];
  const rawDiff = ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', base, head];
  const lsTree = ['ls-tree', '-z', '--full-tree', head, '--', ...reviewedSuites.map(([path]) => path)];
  assert.deepEqual(run(scoped), { result: none, calls: [diff, isAncestor, rawDiff, lsTree] });
  for (const ancestry of [{ status: 1 }, { status: 128 }, { error: new Error('git unavailable') }]) {
    assert.deepEqual(run(scoped, ancestry), { result: all, calls: [diff, isAncestor] });
  }
  for (const untrusted of [
    Buffer.from('\uFEFFscripts/dev/semantic.mjs\0'),
    Buffer.from('scripts/dev/semantic.mjs'),
    Buffer.from([255, 0]),
    Buffer.from('\0'),
    Buffer.from('scripts/dev/semantic.mjs\0scripts/dev/new-module.mjs\0'),
  ]) assert.deepEqual(run(untrusted), { result: all, calls: [diff] });
  assert.deepEqual(run(encode(['docs/DEVELOPMENT_CONTEXT.md'])), { result: none, calls: [diff] });
  for (const invalid of [
    [modify, paths[1], add, paths[0]],
    [modify, paths[0], add, paths[0]],
    [modify.replace('100644 100644', '100644 100664'), paths[0], ...rows.slice(2)],
    [modify.replace(/M$/, 'R100'), paths[0], ...rows.slice(2)],
    [modify.replace(head, zero), paths[0], ...rows.slice(2)],
    [modify, paths[0]],
  ]) assert.deepEqual(run(scoped, undefined, encode(invalid)), { result: all, calls: [diff, isAncestor, rawDiff] });
  for (const invalid of [
    suites.slice(1), [suites[0], suites[0], suites[2]],
    [suites[0].replace('100644', '100755'), ...suites.slice(1)],
    [suites[0].replace(reviewedSuites[0][1], id), ...suites.slice(1)],
  ]) assert.deepEqual(run(scoped, undefined, undefined, encode(invalid)),
    { result: all, calls: [diff, isAncestor, rawDiff, lsTree] });
});

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const git = (root, ...args) => execFileSync('git', args, { cwd: root, windowsHide: true });

function repository(t, omit) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'zryna-checkout-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet', '--template=');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'commit.gpgsign', 'false');
  const put = (path, data) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  };
  const suite = (path, blob) => put(path, git(sourceRoot, 'cat-file', 'blob', blob));
  const commitIndex = () => {
    git(root, 'commit', '--quiet', '-m', 'Fixture revision');
    return git(root, 'rev-parse', 'HEAD').toString().trim();
  };
  const commit = () => {
    git(root, 'add', '-A');
    return commitIndex();
  };
  const classify = (base, head) => classifyGitDiff(base, head,
    (bin, args, options) => spawnSync(bin, args, { ...options, cwd: root }));
  for (const [path, blob] of reviewedSuites) if (path !== omit) suite(path, blob);
  put('scripts/dev.mjs', 'export default 0;\n');
  return { root, put, suite, commit, commitIndex, classify, base: commit() };
}

test('real Git accepts regular edits and the addition of an exact reviewed suite', (t) => {
  const [path, blob] = reviewedSuites[2];
  const fixture = repository(t, path);
  fixture.suite(path, blob);
  fixture.put('scripts/dev.mjs', 'export default 1;\n');
  const first = fixture.commit();
  assert.deepEqual(fixture.classify(fixture.base, first), none);
  fixture.put('scripts/dev/check.mjs', 'export default 2;\n');
  assert.deepEqual(fixture.classify(first, fixture.commit()), none);
});

test('real Git rejects deletes, renames, type changes, changed suites and divergent heads', (t) => {
  const deleted = repository(t);
  rmSync(join(deleted.root, reviewedSuites[0][0]));
  assert.deepEqual(deleted.classify(deleted.base, deleted.commit()), all);

  const renamed = repository(t);
  mkdirSync(join(renamed.root, 'scripts', 'dev'));
  git(renamed.root, 'mv', 'scripts/dev.mjs', 'scripts/dev/check.mjs');
  assert.deepEqual(renamed.classify(renamed.base, renamed.commitIndex()), all);

  const retyped = repository(t);
  const blob = git(retyped.root, 'rev-parse', 'HEAD:scripts/dev.mjs').toString().trim();
  git(retyped.root, 'update-index', '--cacheinfo', `120000,${blob},scripts/dev.mjs`);
  assert.deepEqual(retyped.classify(retyped.base, retyped.commitIndex()), all);

  const changed = repository(t);
  changed.put(reviewedSuites[1][0], 'export {};\n');
  assert.deepEqual(changed.classify(changed.base, changed.commit()), all);

  const diverged = repository(t);
  diverged.put('scripts/dev.mjs', 'export default 1;\n');
  const side = diverged.commit();
  git(diverged.root, 'checkout', '--quiet', '--detach', diverged.base);
  diverged.put('scripts/dev.mjs', 'export default 2;\n');
  assert.deepEqual(diverged.classify(side, diverged.commit()), all);
});

test('the checkout example workflow runs focused Rust and Node tests on both hosts', () => {
  const path = new URL('../../.github/workflows/development-tooling.yml', import.meta.url);
  const parsed = parseDocument(readFileSync(path, 'utf8'));
  assert.deepEqual(parsed.errors, []);
  const workflow = parsed.toJS();
  assert.deepEqual(Object.keys(workflow.on), ['pull_request', 'workflow_dispatch']);
  const { paths } = workflow.on.pull_request;
  for (const file of [
    ...checkoutPaths, 'Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml', 'zryna.workspace.json',
    'scripts/structure/repository.mjs', 'scripts/structure/policy.mjs',
    'scripts/stability-gates/release-build-input.mjs', 'crates/zryna-driver/src/module_closure/**',
    'crates/zryna-semantics/src/**', 'crates/zryna-source/src/**',
  ]) assert(paths.includes(file), file);
  for (const unrelated of ['**', 'docs/**', 'tests/development-*.test.mjs', 'scripts/dev/**', 'crates/**']) {
    assert(!paths.includes(unrelated), unrelated);
  }
  assert(paths.includes('crates/zryna-driver/examples/semantic_context.rs'));
  assert(paths.includes('crates/zryna-driver/examples/semantic_context/**'));
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.jobs), ['semantic-example']);
  const job = workflow.jobs['semantic-example'];
  assert.deepEqual(job.strategy, { 'fail-fast': false, matrix: { os: ['ubuntu-latest', 'windows-latest'] } });
  assert.equal(job['runs-on'], '\${{ matrix.os }}');
  assert.equal(job.if, undefined);
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(job.env.CARGO_TARGET_DIR, 'target');
  assert.equal(job.steps[0].with['persist-credentials'], false);
  for (const step of job.steps) {
    if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/);
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
  }
  assert.equal(job.steps[1].with.toolchain, '1.97.1');
  assert.equal(job.steps[2].with['node-version'], '22.22.1');
  assert.equal(job.steps[3].run, 'cargo fetch --locked');
  assert.equal(job.steps[4].run, 'cargo test --locked -p zryna-driver --example semantic_context');
  assert.equal(job.steps[5].run, 'cargo build --locked -p zryna-driver --example semantic_context');
  assert.match(job.steps[6].run, /\$IsWindows.*'semantic_context\.exe'.*'semantic_context'/);
  assert.match(job.steps[6].run, /\$env:ZRYNA_SEMANTIC_EXAMPLE = \(Resolve-Path -LiteralPath/);
  const tests = checkoutPaths.filter((file) => file.startsWith('tests/'));
  assert.equal(job.steps[6].run.trimEnd().split('\n').at(-1), 'node --test ' + tests.join(' '));
  for (const input of [
    'scripts/development-loop.mjs', 'scripts/development-loop/**', 'tests/development-loop-replay.mjs',
    'tests/development-loop-replay-support.mjs', 'tests/m2-fixtures/valid/**',
    'tests/m2-fixtures/invalid/numeric-condition/**', 'apps/zryna/src/**',
    'crates/zryna-driver/src/**', 'crates/zryna-architecture/src/**', 'crates/zryna-process/src/**',
    'crates/zryna-driver/examples/development_check.rs', 'crates/zryna-driver/examples/incremental_check.rs',
    'crates/zryna-driver/examples/incremental_check/**',
  ]) assert(paths.includes(input), input);
  const examples = '--locked -p zryna-driver --example development_check --example incremental_check';
  assert.equal(job.steps[7].run, 'cargo test ' + examples);
  assert.equal(job.steps[8].run, 'cargo build ' + examples);
  assert.equal(job.steps[9].run, 'cargo build --locked -p zryna --bin zryna');
  const replay = job.steps[10];
  assert.equal(replay.shell, 'pwsh');
  assert.match(replay.run, /\$IsWindows.*'\.exe'/);
  assert.match(replay.run, /examples\/development_check\$suffix/);
  assert.match(replay.run, /examples\/incremental_check\$suffix/);
  assert.equal(replay.run.trimEnd().split('\n').at(-1),
    'node tests/development-loop-replay.mjs $cold $compiler $warm');
  const projectSuites = [
    'tests/development-task.test.mjs', 'tests/development-diagnostic-fix.test.mjs',
    'tests/development-local-project.test.mjs',
  ];
  for (const file of [
    ...projectSuites, 'scripts/dev/command-close.mjs', 'scripts/dev/diagnostic-fix.mjs',
    'scripts/dev/local-project.mjs',
    'scripts/dev/project-check.mjs', 'scripts/dev/project-sample.mjs', 'scripts/dev/task.mjs',
    'scripts/dev/task-spec.mjs', 'spec/diagnostics/diagnostic-fix-v1.schema.json',
  ]) assert(paths.includes(file), file);
  const projects = job.steps[11];
  assert.equal(projects.shell, 'pwsh');
  for (const variable of ['ZRYNA_SEMANTIC_EXAMPLE', 'ZRYNA_NATIVE_CHECK', 'ZRYNA_SAMPLE_COMPILER']) {
    assert(projects.run.includes('$env:' + variable + ' = (Get-Item -LiteralPath '), variable);
  }
  assert.equal(projects.run.trimEnd().split('\n').at(-1),
    'node --test --test-concurrency=1 ' + projectSuites.join(' '));
});
