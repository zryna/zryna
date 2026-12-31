import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseDocument } from 'yaml';
import { parseCanonical, sha256 } from '../scripts/distribution-release/canonical.mjs';
import { ACCEPTED_RECIPE_SHA256 } from '../scripts/distribution-release/check-release-readiness.mjs';
import { qualificationHostEnvironment }
  from '../scripts/distribution-release/observe-qualification-tools.mjs';
import { windowsQualificationEnvironment } from './release-qualification-fixture.mjs';

const path = resolve(import.meta.dirname, '../.github/workflows/release-qualification.yml');
const text = readFileSync(path, 'utf8');
const document = parseDocument(text);
assert.deepEqual(document.errors, []);
const workflow = document.toJS();
const pin = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/;

test('qualification workflow is manual, non-cancellable, and read-only', () => {
  assert.deepEqual(workflow.on, { workflow_dispatch: null });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.jobs), ['admit', 'build', 'compare']);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  for (const job of Object.values(workflow.jobs)) {
    assert.notEqual(job.permissions?.contents, 'write');
    assert.equal(job.permissions?.['id-token'], undefined);
    assert.equal(job.permissions?.attestations, undefined);
    assert.equal(job.environment, undefined);
  }
  assert.doesNotMatch(text, /gh\s+release|refs\/tags|attest|id-token:\s*write/i);
});

test('qualification workflow pins actions and closes the replica topology', () => {
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps) if (step.uses) assert.match(step.uses, pin, step.uses);
  }
  assert.equal(workflow.jobs.build.needs, 'admit');
  assert.equal(workflow.jobs.compare.needs, 'build');
  assert.deepEqual(workflow.jobs.build.strategy.matrix.include.map(({ target, replica }) =>
    `${target}:${replica}`), [
    'x86_64-unknown-linux-gnu:1', 'x86_64-unknown-linux-gnu:2',
    'x86_64-pc-windows-msvc:1', 'x86_64-pc-windows-msvc:2',
  ]);
  assert.match(text, /run-release-qualification\.mjs/);
  assert.match(text, /compare-release-qualifications\.mjs/);
  assert.match(text, /compression-level: 0/);
  assert.match(text, /retention-days: 1/);
  const windows = workflow.jobs.build.steps.find(
    ({ name }) => name === 'Bind exact Windows tools and developer environment');
  assert.match(windows.run, /ZRYNA_QUALIFICATION_FETCH_PATH=/);
  assert.match(windows.run, /ZRYNA_QUALIFICATION_PATH=/);
  const fetchPath = /"ZRYNA_QUALIFICATION_FETCH_PATH=([^"\r\n]+)"/.exec(windows.run);
  const compilePath = /"ZRYNA_QUALIFICATION_PATH=([^"\r\n]+)"/.exec(windows.run);
  assert.equal(fetchPath[1], compilePath[1]);
});

test('every workflow tool consumer installs exact locked dependencies first', () => {
  for (const id of ['admit', 'build', 'compare']) {
    const steps = workflow.jobs[id].steps;
    const checkout = steps.findIndex(step => step.name === 'Checkout exact workflow tooling');
    const setup = steps.findIndex(step => step.uses?.startsWith('pnpm/action-setup@'));
    const install = steps.findIndex(step =>
      step.run === 'pnpm --dir tooling install --frozen-lockfile');
    const consumer = steps.findIndex(step =>
      typeof step.run === 'string' && step.run.includes('tooling/scripts/distribution-release/'));
    assert(checkout >= 0, `${id}: exact tooling checkout is required`);
    assert(setup > checkout, `${id}: pinned pnpm setup must follow tooling checkout`);
    assert(install > setup, `${id}: locked tooling install must follow pnpm setup`);
    assert(consumer > install, `${id}: tooling cannot execute before its locked install`);
  }
});

test('qualification binds bounded expected Windows developer path identities', () => {
  const environment = windowsQualificationEnvironment();
  assert(environment.INCLUDE.length > 512 && environment.INCLUDE.length <= 1024);
  assert.deepEqual(qualificationHostEnvironment('x86_64-pc-windows-msvc', environment), {
    INCLUDE: environment.INCLUDE,
    LIB: environment.LIB,
    LIBPATH: environment.LIBPATH,
    PATH: environment.ZRYNA_QUALIFICATION_PATH,
    SystemRoot: environment.SystemRoot,
  });
  assert.deepEqual(qualificationHostEnvironment('x86_64-unknown-linux-gnu', environment), {});

  const unexpected = windowsQualificationEnvironment();
  unexpected.INCLUDE = unexpected.INCLUDE.replace(/[^;]+$/, String.raw`C:\temp\include`);
  assert.throws(() => qualificationHostEnvironment('x86_64-pc-windows-msvc', unexpected),
    /Windows INCLUDE environment differs/);
  const traversal = windowsQualificationEnvironment();
  traversal.LIB = traversal.LIB.replace('ATLMFC\\lib', 'ATLMFC\\unused\\..\\lib');
  assert.throws(() => qualificationHostEnvironment('x86_64-pc-windows-msvc', traversal),
    /Windows LIB environment differs/);
  const control = windowsQualificationEnvironment();
  control.LIB += '\n';
  assert.throws(() => qualificationHostEnvironment('x86_64-pc-windows-msvc', control),
    /Windows LIB environment differs/);
  for (const systemRoot of [String.raw`C:\temp\..\Windows`, 'C:/Windows']) {
    const noncanonical = windowsQualificationEnvironment();
    noncanonical.SystemRoot = systemRoot;
    assert.throws(() => qualificationHostEnvironment('x86_64-pc-windows-msvc', noncanonical),
      /Windows SystemRoot environment differs/);
  }
  const unbounded = windowsQualificationEnvironment();
  unbounded.INCLUDE = unbounded.INCLUDE.replace('14.44.35207', `14.${'4'.repeat(1024)}`);
  assert.throws(() => qualificationHostEnvironment('x86_64-pc-windows-msvc', unbounded),
    /Windows INCLUDE environment differs/);
});

test('distribution contract tracks the protected tag and both recipe authorities', () => {
  const root = resolve(import.meta.dirname, '..');
  const doc = readFileSync(resolve(root, 'spec/release/DISTRIBUTION_RELEASE_V1.md'), 'utf8');
  const release = parseDocument(readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8'));
  assert.deepEqual(release.errors, []);
  const [tag] = release.toJS().on.push.tags;
  const [production, qualification] = ['release', 'qualification'].map((kind) => {
    const file = `${kind}-recipe-v1.json`;
    const bytes = readFileSync(resolve(root, 'scripts/distribution', file));
    const { versionCandidate, status, productionAdmission } = parseCanonical(bytes.toString('utf8'));
    return { file, versionCandidate, status, productionAdmission, digest: sha256(bytes) };
  });
  assert.equal(tag, `v${production.versionCandidate}`);
  assert.equal(production.digest, ACCEPTED_RECIPE_SHA256);
  assert.notEqual(qualification.digest, ACCEPTED_RECIPE_SHA256);
  assert.ok(doc.includes(`[\`${tag}\`](https://github.com/zryna/zryna/releases/tag/${tag})`));
  assert.ok(doc.includes(`\`${ACCEPTED_RECIPE_SHA256}\``));
  const rows = doc.split(/\r?\n/).filter((line) => /^\|\s*\[.*-recipe-v1\.json\]/.test(line))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
  assert.deepEqual(rows, [production, qualification].map((recipe) => {
    const { file, versionCandidate, status, productionAdmission } = recipe;
    return [
      `[${file}](../../scripts/distribution/${file})`,
      ...[versionCandidate, status, productionAdmission].map((value) => `\`${value}\``),
    ];
  }));
});
