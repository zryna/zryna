import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseDocument } from 'yaml';
import { canonicalBounded, parseCanonical, sha256 } from '../scripts/distribution-release/canonical.mjs';
import {
  compareProductionCandidateBuilds, validateProductionCandidateReproduction,
} from '../scripts/distribution-release/compare-production-candidate-builds.mjs';
import { validateReproduction } from '../scripts/distribution-release/compare-release-builds.mjs';
import {
  validateProductionCandidateAuthority,
} from '../scripts/distribution-release/production-candidate-authority.mjs';
import {
  acceptProductionCandidate,
} from '../scripts/distribution-release/run-installed-acceptance.mjs';
import { MAX_RELEASE_DOCUMENT } from '../scripts/distribution-release/release-files.mjs';
import { runProductionCandidateBuild } from '../scripts/distribution-release/run-production-candidate-build.mjs';
import { validateReleaseTagReceipt } from '../scripts/distribution-release/validate-release-tag-receipt.mjs';
import {
  installedCandidate, LINUX, WINDOWS, writeCandidateBuild,
} from './release-production-candidate-fixture.mjs';

const COMMIT = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const RECIPE = { format: 'zryna.distribution-recipe.v1', sha256: 'c'.repeat(64) };

function authority() {
  const runId = '34752906563';
  const requiredContexts = [
    'adapter', 'm0', 'm2', 'm3', 'rust (ubuntu-latest)', 'rust (windows-latest)',
  ];
  return {
    format: 'zryna.release-production-candidate-authority.v1',
    status: 'production-candidate', productionAdmission: 'forbidden', versionCandidate: '0.2.3',
    observedSourceRef: 'refs/heads/main',
    intendedRelease: { ref: 'refs/tags/v0.2.3', tagProvenance: 'not-observed' },
    source: { repository: 'https://github.com/zryna/zryna', ref: 'refs/heads/main',
      commit: COMMIT, tree: TREE, sourceDateEpoch: 1_789_081_200 },
    workflow: { path: '.github/workflows/release-production-candidate.yml',
      size: 100, sha256: 'd'.repeat(64) },
    gates: {
      format: 'zryna.preassembly-gates.v1', repository: 'https://github.com/zryna/zryna',
      workflow: '.github/workflows/ci.yml', runId, runAttempt: 1,
      runUrl: `https://github.com/zryna/zryna/actions/runs/${runId}`, sourceCommit: COMMIT,
      requiredContexts,
      requiredJobs: requiredContexts.map((name, index) => ({ name, conclusion: 'success',
        sourceCommit: COMMIT, runId, runAttempt: 1,
        jobId: String(index + 1), checkRunId: String(index + 11) })),
    },
  };
}

function roots(t) {
  const root = resolve(mkdtempSync(join(tmpdir(), 'zryna-production-candidate-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function reproduce(root, target, archive = Buffer.from('candidate archive')) {
  const firstRoot = join(root, 'first');
  const secondRoot = join(root, 'second');
  const inputRoot = join(root, 'reproduced');
  const { source, intendedRelease } = authority();
  const build = { target, archive, source, intendedRelease, recipe: RECIPE };
  writeCandidateBuild(firstRoot, 1, build);
  writeCandidateBuild(secondRoot, 2, build);
  const reproduced = compareProductionCandidateBuilds({
    firstRoot, secondRoot, outputRoot: inputRoot, target,
  });
  return { inputRoot, reproduced };
}

test('candidate authority distinguishes observed main from an unobserved intended tag', () => {
  const value = authority();
  assert.equal(validateProductionCandidateAuthority(value), value);
  for (const mutate of [
    (copy) => { copy.source.ref = 'refs/tags/v0.2.3'; },
    (copy) => { copy.intendedRelease.tagProvenance = 'observed'; },
    (copy) => { copy.productionAdmission = 'allowed'; },
    (copy) => { copy.format = 'zryna.release-qualification-source.v1'; },
  ]) {
    const copy = structuredClone(value);
    mutate(copy);
    assert.throws(() => validateProductionCandidateAuthority(copy),
      /R406-PRODUCTION-CANDIDATE-AUTHORITY/);
  }
  assert.throws(() => validateReleaseTagReceipt(value), /R406-TAG-SCHEMA/);
});

test('candidate runner rejects qualification admission before any production build', async (t) => {
  const root = roots(t);
  const admissionRoot = join(root, 'admission');
  const outputRoot = join(root, 'output');
  const sourceRoot = join(root, 'source');
  mkdirSync(admissionRoot);
  mkdirSync(sourceRoot);
  writeFileSync(join(admissionRoot, 'qualification-source.json'), '{}');
  await assert.rejects(() => runProductionCandidateBuild({
    admissionRoot, outputRoot, sourceRoot, target: LINUX, replica: 1,
    environment: {
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'zryna/zryna',
      GITHUB_REF: 'refs/heads/main', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main',
      GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: COMMIT, GITHUB_WORKFLOW_SHA: COMMIT,
      GITHUB_WORKFLOW_REF:
        'zryna/zryna/.github/workflows/release-production-candidate.yml@refs/heads/main',
    },
  }), /R406-RELEASE-FILE: release file inventory differs/);
});

test('candidate runner fails closed while the production recipe digest is unaccepted', async (t) => {
  const root = roots(t);
  const admissionRoot = join(root, 'admission');
  const outputRoot = join(root, 'output');
  const sourceRoot = join(root, 'source');
  mkdirSync(admissionRoot);
  mkdirSync(sourceRoot);
  writeFileSync(join(admissionRoot, 'candidate-authority.json'),
    `${canonicalBounded(authority())}\n`);
  const recipe = readFileSync(resolve(import.meta.dirname, '..', 'scripts', 'distribution',
    'release-recipe-v1.json'));
  const spawn = (_executable, args) => ({ status: 0, stdout: args[0] === 'ls-tree'
    ? Buffer.from(`100644 blob ${'e'.repeat(40)}\tscripts/distribution/release-recipe-v1.json\0`)
    : recipe });
  await assert.rejects(() => runProductionCandidateBuild({
    admissionRoot, outputRoot, sourceRoot, target: LINUX, replica: 1, spawn,
    acceptedRecipeSha256: null,
    environment: {
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'zryna/zryna',
      GITHUB_REF: 'refs/heads/main', GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main',
      GITHUB_REF_PROTECTED: 'true', GITHUB_SHA: COMMIT, GITHUB_WORKFLOW_SHA: COMMIT,
      GITHUB_WORKFLOW_REF:
        'zryna/zryna/.github/workflows/release-production-candidate.yml@refs/heads/main',
      ZRYNA_TARGET: LINUX, ZRYNA_REPLICA: '1',
    },
  }), /recipe bytes differ from the independently accepted digest/);
});

for (const [target, other, native] of [
  [LINUX, WINDOWS, 'built-and-ran'],
  [WINDOWS, LINUX, 'unsupported'],
]) {
  test(`candidate installation binds the exact source and archive for ${target}`, async (t) => {
    const root = roots(t);
    const archive = Buffer.from(`candidate archive for ${target}`);
    const archiveSha256 = sha256(archive);
    const { inputRoot, reproduced } = reproduce(root, target, archive);
    assert.throws(() => validateReproduction(reproduced, target),
      /R406-REPRODUCTION: reproduction result schema differs/);
    const outputRoot = join(root, 'acceptance');
    const workRoot = join(root, 'work');
    mkdirSync(workRoot);
    const { source, intendedRelease } = authority();
    const { files, distribution, spawn, nativeOperations } = installedCandidate(target);
    const receipt = await acceptProductionCandidate({
      inputRoot, outputRoot, workRoot, target, spawn,
      verifyArchiveImpl: async (bytes, descriptor, options) => {
        assert.deepEqual(options, { productionCandidate: true });
        assert.deepEqual(bytes, archive);
        assert.equal(descriptor.target.triple, target);
        assert.equal(descriptor.target.archiveFormat, target === LINUX ? 'tar-gzip' : 'zip');
        assert.equal(descriptor.sha256, archiveSha256);
        assert.deepEqual(descriptor.source, source);
        assert.deepEqual(descriptor.recipe, RECIPE);
        return { archiveSha256, files, distribution };
      },
    });
    assert.deepEqual(nativeOperations, target === LINUX ? ['build', 'run'] : ['run']);
    const expected = {
      format: 'zryna.production-candidate-installed-acceptance.v1',
      status: 'production-candidate', productionAdmission: 'forbidden',
      observedSource: source, intendedRelease, target, archiveSha256,
      checks: {
        collision: true, relocated: true, path: true, version: true, locale: 'tr_TR.UTF-8',
        project: true, javascript: true, webassembly: true, native, tamperSubjects: 3,
        uninstall: true, userFilesRetained: true,
      },
    };
    assert.deepEqual(receipt, expected);
    const name = 'production-candidate-installed-acceptance.json';
    assert.deepEqual(readdirSync(outputRoot), [name]);
    const saved = readFileSync(join(outputRoot, name));
    assert.deepEqual(parseCanonical(saved.toString('utf8')), expected);
    assert.deepEqual(saved, Buffer.from(`${canonicalBounded(expected)}\n`));
  });

  test(`candidate installation rejects ${other} evidence for ${target}`, async (t) => {
    const root = roots(t);
    const { inputRoot } = reproduce(root, other);
    const outputRoot = join(root, 'acceptance');
    const workRoot = join(root, 'work');
    mkdirSync(workRoot);
    await assert.rejects(acceptProductionCandidate({
      inputRoot, outputRoot, workRoot, target,
      verifyArchiveImpl: () => assert.fail('unexpected archive verification'),
      spawn: () => assert.fail('unexpected installed command'),
    }), /R406-PRODUCTION-CANDIDATE-REPRODUCTION: reproduction identity differs/);
    assert(!existsSync(outputRoot));
  });
}

test('candidate reproduction rejects malformed build evidence', (t) => {
  const { reproduced: value } = reproduce(roots(t), LINUX);
  for (const mutate of [
    (copy) => { copy.builds[0].unexpected = true; },
    (copy) => { copy.builds[0].manifestSha256 = 'not-a-digest'; },
    (copy) => { copy.builds[1].replica = 3; },
  ]) {
    const copy = structuredClone(value);
    mutate(copy);
    assert.throws(() => validateProductionCandidateReproduction(copy, LINUX),
      /R406-PRODUCTION-CANDIDATE-REPRODUCTION/);
  }
});

test('candidate installed-acceptance CLI recognizes the literal boolean switch', (t) => {
  const root = roots(t);
  const inputRoot = join(root, 'missing-input');
  const outputRoot = join(root, 'output');
  const workRoot = join(root, 'work');
  const result = spawnSync(process.execPath, [
    resolve(import.meta.dirname, '..', 'scripts', 'distribution-release',
      'run-installed-acceptance.mjs'),
    '--input', inputRoot, '--output', outputRoot, '--work', workRoot, '--candidate', 'true',
  ], { encoding: 'utf8', env: { ...process.env, ZRYNA_TARGET: LINUX } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /production-candidate-reproduction\.json/);
  assert.doesNotMatch(result.stderr, /optional --candidate true/);
});

test('candidate installed-acceptance CLI reads archives beyond the document bound', (t) => {
  const root = roots(t);
  const outputRoot = join(root, 'output');
  const workRoot = join(root, 'work');
  const archive = Buffer.alloc(MAX_RELEASE_DOCUMENT + 1, 0x78);
  const { inputRoot } = reproduce(root, LINUX, archive);
  mkdirSync(workRoot);
  const result = spawnSync(process.execPath, [
    resolve(import.meta.dirname, '..', 'scripts', 'distribution-release',
      'run-installed-acceptance.mjs'),
    '--input', inputRoot, '--output', outputRoot, '--work', workRoot, '--candidate', 'true',
  ], { encoding: 'utf8', env: { ...process.env, ZRYNA_TARGET: LINUX } });
  assert.equal(result.status, 1);
  const expectedRejection = process.versions.node === '22.22.1'
      && process.versions.zlib === '1.3.1-e00f703'
    ? /incorrect header check/
    : /D422-ADMISSION: archive Node\/zlib recipe mismatch/;
  assert.match(result.stderr, expectedRejection);
  assert.doesNotMatch(result.stderr, /must be one direct regular file within its byte bound/);
});

test('candidate workflow is protected-main, read-only, and has no publisher or signing authority', () => {
  const path = resolve(import.meta.dirname, '..', '.github', 'workflows',
    'release-production-candidate.yml');
  const parsed = parseDocument(readFileSync(path, 'utf8'));
  assert.deepEqual(parsed.errors, []);
  const workflow = parsed.toJS();
  assert.deepEqual(workflow.on, { workflow_dispatch: null });
  assert.deepEqual(Object.keys(workflow.jobs), ['admit', 'build', 'reproduce', 'installed-acceptance']);
  assert.equal(workflow.jobs.build.env.CARGO_HOME,
    '${{ github.workspace }}/zryna-bootstrap-cargo');
  for (const job of Object.values(workflow.jobs)) {
    assert.notEqual(job.permissions?.contents, 'write');
    assert.equal(job.permissions?.['id-token'], undefined);
    assert.equal(job.environment, undefined);
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/);
      if (step.uses?.startsWith('actions/checkout@')) {
        assert.equal(step.with['persist-credentials'], false);
      }
    }
  }
  assert(!JSON.stringify(workflow).includes('publish-draft-release'));
  assert(!JSON.stringify(workflow).includes('actions/attest'));
  assert.equal(workflow.jobs['installed-acceptance'].steps
    .filter(({ name }) => name === 'Install workflow dependencies').length, 1);
});
