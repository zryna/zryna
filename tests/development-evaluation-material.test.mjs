import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  parseCheckoutInventory, readCheckoutInventory, recordMaterial, verifyCheckout, verifyFixtures,
} from '../scripts/dev/evaluation-material.mjs';
import { freshProject, program } from '../scripts/dev/evaluation-project.mjs';
import { commit, git } from '../scripts/structure/repository.mjs';

test('approved tracked bytes and fixture bytes must match in both independent roots', async t => {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'ze-material-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repository = join(scratch, 'repository');
  const candidate = join(scratch, 'candidate');
  const clean = join(scratch, 'clean');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--template=']);
  mkdirSync(join(repository, 'tests'));
  writeFileSync(join(repository, 'tests', 'readme.txt'), 'Original\n');
  git(repository, ['add', '--', 'tests/readme.txt']);
  git(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=unused', 'commit', '-qm', 'Fixture']);
  const revision = commit(repository, 'HEAD');
  const inventory = readCheckoutInventory(repository, revision);
  const files = { 'main.zry': 'export function f(): i32 { return 1; }\n', 'result.zry': null };
  const fileBytes = Buffer.byteLength(files['main.zry']);
  const checks = [];
  for (const [phase, root] of [['candidate-checkout', candidate], ['clean-checkout', clean]]) {
    freshProject(repository, revision, root, files);
    assert(await recordMaterial(checks, phase, () => verifyCheckout(root, inventory, files)));
    assert.deepEqual(verifyFixtures(root, files), { files: 1, bytes: fileBytes });
  }
  assert.deepEqual(checks.map(({ phase, status, files: count, bytes }) => ({ phase, status, count, bytes })), [
    { phase: 'candidate-checkout', status: 'verified', count: 2, bytes: 9 + fileBytes },
    { phase: 'clean-checkout', status: 'verified', count: 2, bytes: 9 + fileBytes },
  ]);

  writeFileSync(join(candidate, 'tests', 'readme.txt'), 'Modified\n');
  assert.equal(commit(candidate, 'HEAD'), revision);
  assert.equal(await recordMaterial(checks, 'candidate-checkout', () => verifyCheckout(candidate, inventory, files)), false);
  assert.equal(checks.at(-1).reason, 'unverified-material');
  await assert.rejects(verifyCheckout(candidate, inventory, files));

  writeFileSync(join(clean, program, 'main.zry'), files['main.zry'].replace('return 1', 'return 2'));
  await assert.rejects(verifyCheckout(clean, inventory, files));
  assert.throws(() => verifyFixtures(clean, files));
  writeFileSync(join(clean, program, 'main.zry'), files['main.zry']);
  writeFileSync(join(clean, program, 'result.zry'), 'unexpected');
  await assert.rejects(verifyCheckout(clean, inventory, files));
  assert.throws(() => verifyFixtures(clean, files));
  assert.equal(checks.length, 3);
});

test('malformed tracked inventories are rejected before any material reader', () => {
  const blob = 'a'.repeat(40);
  const record = '100644 blob ' + blob + '      1\tfile\0';
  assert.deepEqual(parseCheckoutInventory(Buffer.from(record)), {
    rows: [['file', 1, '100644', blob]], bytes: 1,
  });
  for (const malformed of [
    '', record.slice(0, -1), record + record, record + record.replace('file', 'FILE'),
    record.replace('file', 'file\n'),
    record.replace('file', '../file'), record.replace('file', '.git/config'),
    record.replace('100644', '120000'), record.replace('      1', '999999999999999999999'),
    record.replace('      1', String(193 * 1024 * 1024)),
  ]) assert.throws(() => parseCheckoutInventory(Buffer.from(malformed)), /unverified evaluation material/);
  assert.throws(() => parseCheckoutInventory(Buffer.concat([Buffer.from(record), Buffer.from([0xff])])));
});

test('verification waits for a pending reader and records an unconfirmed timeout', async () => {
  const checks = [];
  const pending = Promise.withResolvers();
  const recorded = recordMaterial(checks, 'clean-checkout', () => pending.promise);
  assert.equal(checks.length, 0);
  pending.reject(Object.assign(new Error(), { code: 'ETIMEDOUT', cleanupUnconfirmed: true }));
  assert.equal(await recorded, false);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, 'unavailable');
  assert.equal(checks[0].reason, 'timeout');
  assert.equal(checks[0].scratchRetained, true);
});
