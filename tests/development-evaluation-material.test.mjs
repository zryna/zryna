import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  parseCheckoutInventory, readCheckoutInventory, recordMaterial, verifyCheckout, verifyFixtures,
} from '../scripts/dev/evaluation-material.mjs';
import { verifyMaterial } from '../scripts/performance-proposal/trial.mjs';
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

test('checkout verification hashes full and partial batches and rejects any mismatched member', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'checkout-batch-'));
  try {
    mkdirSync(join(root, '.git'));
    const rows = Array.from({ length: 9 }, (_, index) => {
      const name = index + '.zry';
      const value = Buffer.alloc(index ? 65536 + index : 0, 65 + index);
      writeFileSync(join(root, name), value);
      const hash = createHash('sha1').update('blob ' + value.length + '\0').update(value).digest('hex');
      return [name, value.length, '100644', hash];
    });
    const bytes = rows.reduce((sum, row) => sum + row[1], 0);
    const verify = () => verifyMaterial(root, { rows, bytes }, cap => cap);
    assert.deepEqual(await verify(), { files: rows.length, bytes });
    for (const index of [0, 4, 8]) {
      const original = rows[index][3];
      rows[index][3] = '0'.repeat(40);
      await assert.rejects(verify(), /content differs/);
      rows[index][3] = original;
    }
    assert.deepEqual(await verify(), { files: rows.length, bytes });

    const hook = join(root, '.git', 'observe.cjs');
    writeFileSync(hook, `
      const fs = require('node:fs');
      const { open, closeSync, writeFileSync } = fs;
      const live = new Set();
      let started = 0;
      fs.open = (path, flags, done) => {
        const first = ++started === 1;
        open(path, flags, (error, fd) => {
          if (!error) live.add(fd);
          if (first && require('node:path').dirname(path) === process.argv[2]) writeFileSync(path, 'changed');
          setTimeout(done, first ? 0 : 20, error, fd);
        });
      };
      fs.closeSync = fd => {
        closeSync(fd);
        live.delete(fd);
      };
      require('node:module').syncBuiltinESMExports();
      process.on('exit', () => process.stderr.write(JSON.stringify([started, live.size])));
    `);
    const result = spawnSync(process.execPath, [
      '--require', hook, 'scripts/performance-proposal/material.mjs', root,
    ], { input: JSON.stringify(rows), encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), [4, 0]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
