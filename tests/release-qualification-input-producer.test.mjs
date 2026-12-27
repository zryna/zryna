import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { rustMaterials } from '../scripts/distribution/rust-materials.mjs';
import { acquireQualificationMaterials } from '../scripts/distribution-release/acquire-qualification-materials.mjs';
import { canonicalBounded, sha256 } from '../scripts/distribution-release/canonical.mjs';
import { compileReleaseQualification } from '../scripts/distribution-release/compile-release-qualification.mjs';
import { createReleaseQualificationInput } from '../scripts/distribution-release/create-release-qualification-input.mjs';
import { qualificationHostEnvironment } from '../scripts/distribution-release/observe-qualification-tools.mjs';
import { loadQualificationRecipe } from '../scripts/distribution-release/run-release-qualification.mjs';
import { validateReleaseQualificationInput } from '../scripts/distribution-release/validate-release-qualification-input.mjs';
import { windowsQualificationEnvironment } from './release-qualification-fixture.mjs';

const COMMIT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PATH = 'scripts/distribution/qualification-recipe-v1.json';
const RECIPE = readFileSync(join(ROOT, PATH));
const PRODUCTION = readFileSync(join(ROOT, 'scripts/distribution/release-recipe-v1.json'));

function bytes(value) {
  return Buffer.from(`${canonicalBounded(value)}\n`);
}

function tool(name, version, origin, digit) {
  return { name, version, origin, size: 100 + digit, sha256: digit.toString(16).repeat(64),
    observationEvidenceSha256: ((digit + 1) % 16).toString(16).repeat(64) };
}

function fixture() {
  const sourceBytes = bytes({
    format: 'zryna.release-qualification-source.v1', status: 'provisional-candidate',
    productionAdmission: 'forbidden', versionCandidate: '0.2.3',
    source: { repository: 'https://github.com/zryna/zryna', ref: 'refs/heads/main',
      commit: COMMIT, tree: TREE, sourceDateEpoch: 1_789_081_200 },
    workflow: { path: '.github/workflows/release-qualification.yml', size: 100,
      sha256: 'c'.repeat(64) },
  });
  const architectureBytes = bytes({
    format: 'zryna.release-qualification-architecture.v1', status: 'provisional-candidate',
    productionAdmission: 'forbidden',
    source: { repository: 'https://github.com/zryna/zryna', ref: 'refs/heads/main',
      commit: COMMIT, tree: TREE },
    command: ['cargo', 'run', '--locked', '-p', 'zryna', '--', 'architecture', 'check', '--json'],
    toolchain: { channel: '1.97.1', cargoVersion: 'cargo 1.97.1 (c980f4866 2026-06-30)',
      cargoSha256: 'd'.repeat(64), rustcVersion: 'rustc 1.97.1 (8bab26f4f 2026-07-14)',
      rustcSha256: 'e'.repeat(64) },
    inputs: ['Cargo.lock', 'Cargo.toml', 'rust-toolchain.toml', 'zryna.workspace.json']
      .map((logicalPath, index) => ({ logicalPath, size: 10 + index,
        sha256: String(index + 1).repeat(64) })),
    report: { diagnostics: [] },
  });
  const jobs = ['adapter', 'm0', 'm2', 'm3', 'rust (ubuntu-latest)', 'rust (windows-latest)'];
  const gateBytes = bytes({
    format: 'zryna.release-qualification-gates.v1', status: 'provisional-candidate',
    productionAdmission: 'forbidden', repository: 'https://github.com/zryna/zryna',
    sourceRef: 'refs/heads/main', workflow: '.github/workflows/ci.yml', runId: '123456789',
    runAttempt: 1, runUrl: 'https://github.com/zryna/zryna/actions/runs/123456789',
    sourceCommit: COMMIT, requiredContexts: jobs,
    requiredJobs: jobs.map((name, index) => ({ name, conclusion: 'success', sourceCommit: COMMIT,
      runId: '123456789', runAttempt: 1, jobId: String(100 + index),
      checkRunId: String(200 + index) })),
  });
  return { sourceBytes, architectureBytes, gateBytes, recipeBytes: RECIPE,
    target: 'x86_64-unknown-linux-gnu',
    capturedMaterials: [{ path: 'LICENSE', mode: 0o644, data: Buffer.from('license\n') }],
    tools: {
      toolchains: [
        tool('cargo', '1.97.1', 'repository:rust-toolchain.toml', 1),
        tool('node', '22.22.1', 'https://nodejs.org/dist/v22.22.1/', 3),
        tool('rustc', '1.97.1', 'repository:rust-toolchain.toml', 5),
      ],
      nativeTools: [tool('inspector', 'GNU readelf 2.42',
        'ubuntu-24.04:/usr/bin/x86_64-linux-gnu-readelf', 7),
        tool('linker', 'gcc 13.2.0', 'ubuntu-24.04:/usr/bin/x86_64-linux-gnu-gcc-13', 9),
        tool('xz', 'xz 5.6.1', 'ubuntu-24.04:/usr/bin/xz', 1)],
    } };
}

test('creates one closed provisional input from authenticated receipts, materials, and observations', () => {
  const value = createReleaseQualificationInput(fixture());
  assert.equal(value.productionAdmission, 'forbidden');
  assert.equal(value.recipeProposal.sha256, sha256(RECIPE));
  assert.equal(value.sourceReceipt.logicalPath, 'qualification/source.json');
  assert.equal(value.materials.files[0].material, 'source');
  assert.deepEqual(value.compile.encodedLinkerFlags, ['-Wl,--build-id=none']);
});

test('rejects receipt drift and production recipe admission', () => {
  const drift = fixture();
  const gates = JSON.parse(drift.gateBytes.toString('utf8'));
  gates.sourceCommit = 'f'.repeat(40);
  drift.gateBytes = bytes(gates);
  assert.throws(() => createReleaseQualificationInput(drift));

  const production = fixture();
  production.recipeBytes = PRODUCTION;
  assert.throws(() => createReleaseQualificationInput(production), /recipe proposal differs/);
});

test('loads the pinned proposal from the admitted Git revision for both targets', () => {
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, windowsHide: true });
  const [commit, tree] = git('rev-parse', 'HEAD', 'HEAD^{tree}').toString().trim().split('\n');
  const source = { commit, tree, ref: 'refs/heads/main' };
  assert.equal(sha256(PRODUCTION), '0f522abd343ba4e3c07a38d93c778fa7a0e30aac2295abe1f075091f6b6d7db1');
  assert.deepEqual(JSON.parse(RECIPE).compile, JSON.parse(PRODUCTION).compile);
  for (const target of ['x86_64-unknown-linux-gnu', 'x86_64-pc-windows-msvc']) {
    const options = { sourceRoot: ROOT, source, target };
    const recipeBytes = loadQualificationRecipe(options);
    assert.deepEqual(recipeBytes, git('show', commit + ':' + PATH));
    const value = fixture();
    if (target === 'x86_64-pc-windows-msvc') {
      value.tools.hostEnvironment = qualificationHostEnvironment(target, windowsQualificationEnvironment());
    }
    const input = createReleaseQualificationInput({ ...value, recipeBytes, target });
    assert.deepEqual(input.recipeProposal, { gitPath: PATH, size: RECIPE.length, sha256: sha256(RECIPE) });
    for (const key of ['commit', 'tree']) {
      assert.throws(() => loadQualificationRecipe({ ...options, source: { ...source, [key]: '0'.repeat(40) } }),
        /qualification checkout differs/);
    }
    for (const change of [{ gitPath: 'scripts/distribution/release-recipe-v1.json' },
      { size: RECIPE.length + 1 }, { sha256: sha256(PRODUCTION) }]) {
      assert.throws(() => validateReleaseQualificationInput({ ...input,
        recipeProposal: { ...input.recipeProposal, ...change } }), /QUALIFICATION-INPUT-SCHEMA/);
    }
  }
});

test('binds both Rust selections to the reviewed workspace before any requests', async () => {
  const architectureReceipt = JSON.parse(fixture().architectureBytes);
  const qualificationSource = architectureReceipt.source;
  for (const entry of architectureReceipt.inputs) {
    const data = readFileSync(join(ROOT, entry.logicalPath));
    Object.assign(entry, { size: data.length, sha256: sha256(data) });
  }
  for (const [target, count] of [['x86_64-unknown-linux-gnu', 163], ['x86_64-pc-windows-msvc', 170]]) {
    const context = { qualificationSource, architectureReceipt };
    const records = rustMaterials(target, context);
    assert.equal(records.length, count);
    assert.deepEqual(records.filter(({ name }) => name === 'wasmtime').map(({ version }) => version),
      ['48.0.12']);
    assert.throws(() => rustMaterials(target, { ...context, productionCandidate: true }), /source binding/);
    let requests = 0;
    const options = { sourceRoot: ROOT, target, sourceRef: qualificationSource.ref,
      sourceCommit: qualificationSource.commit, fetchImpl() { requests += 1; } };
    await assert.rejects(acquireQualificationMaterials(options), /qualification material source differs/);
    for (const change of [
      receipt => { receipt.inputs[0].sha256 = 'f'.repeat(64); },
      receipt => { receipt.source.tree = 'e'.repeat(40); },
      receipt => { receipt.productionAdmission = 'allowed'; },
    ]) {
      const receipt = structuredClone(architectureReceipt);
      change(receipt);
      await assert.rejects(acquireQualificationMaterials({ ...options, qualificationSource,
        architectureReceipt: receipt }), /qualification Rust material source binding/);
    }
    assert.equal(requests, 0);
  }
});

test('retains bounded observed Windows developer environment through isolated compile', (t) => {
  const value = fixture();
  value.target = 'x86_64-pc-windows-msvc';
  const observedEnvironment = windowsQualificationEnvironment();
  value.tools.hostEnvironment = qualificationHostEnvironment(value.target, observedEnvironment);
  const input = createReleaseQualificationInput(value);
  assert.equal(input.compile.environment.find(({ name }) => name === 'INCLUDE').value,
    observedEnvironment.INCLUDE);
  const parent = realpathSync.native(mkdtempSync(
    join(tmpdir(), 'zryna-qualification-producer-compile-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const sourceRoot = join(parent, 'source');
  const workRoot = join(parent, 'work');
  const cargoHome = join(workRoot, 'cargo-home');
  mkdirSync(sourceRoot);
  mkdirSync(workRoot);
  mkdirSync(cargoHome);
  const paths = {};
  const records = new Map([...input.toolchains, ...input.nativeTools]
    .map((record) => [record.name, record]));
  for (const [name, data] of [['cargo', Buffer.from('cargo')], ['rustc', Buffer.from('rustc')],
    ['linker', Buffer.from('linker')]]) {
    paths[name] = join(parent, `${name}.exe`);
    writeFileSync(paths[name], data);
    records.get(name).size = data.length;
    records.get(name).sha256 = sha256(data);
  }
  const binding = Buffer.from(`${canonicalBounded(input)}\n`);
  compileReleaseQualification({ binding, sourceRoot, workRoot, cargoHome,
    observedTools: { toolchains: input.toolchains, nativeTools: input.nativeTools, paths },
    spawn(_executable, _args, options) {
      assert.equal(options.env.INCLUDE, observedEnvironment.INCLUDE);
      const output = join(workRoot, 'target', input.target.triple, 'release');
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'zryna.exe'), Buffer.alloc(64, 7));
      return { status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } });

  value.tools.hostEnvironment.INCLUDE = 'I'.repeat(1025);
  assert.throws(() => createReleaseQualificationInput(value),
    /host environment INCLUDE differs/);
});
