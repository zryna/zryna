import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEvaluationScratch } from '../scripts/dev/evaluation-scratch.mjs';

const failure = code => Object.assign(new Error(code), { code });

function fixture(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'ze-cleanup-test-'));
  t.after(() => rmSync(parent, { recursive: true }));
  const scratch = createEvaluationScratch(parent);
  for (const checkout of ['candidate', 'clean']) {
    const path = join(scratch.path, checkout);
    mkdirSync(path);
    writeFileSync(join(path, 'result'), checkout);
  }
  const neighbor = join(parent, 'outside');
  writeFileSync(neighbor, 'preserved');
  return { parent, scratch, neighbor };
}

test('Windows transient cleanup waits and then removes only the owned arm directory', async t => {
  const { scratch, neighbor } = fixture(t);
  const waits = [];
  let attempts = 0;
  await scratch.cleanup({
    platform: 'win32',
    wait: delay => { waits.push(delay); },
    remove: (path, options) => {
      assert.equal(path, scratch.path);
      assert.deepEqual(options, { recursive: true });
      attempts++;
      if (attempts === 1) throw failure('EBUSY');
      if (attempts === 2) throw failure('EPERM');
      rmSync(path, options);
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [100, 200]);
  assert.equal(existsSync(scratch.path), false);
  assert.equal(readFileSync(neighbor, 'utf8'), 'preserved');
});

test('a persistent Windows sharing failure stops after exactly five bounded retries', async t => {
  const { scratch } = fixture(t);
  const waits = [];
  let attempts = 0;
  const busy = failure('EBUSY');
  await assert.rejects(scratch.cleanup({
    platform: 'win32',
    wait: delay => { waits.push(delay); },
    remove: () => {
      attempts++;
      throw busy;
    },
  }), error => error === busy);
  assert.equal(attempts, 6);
  assert.deepEqual(waits, [100, 200, 300, 400, 500]);
  assert.equal(readFileSync(join(scratch.path, 'clean', 'result'), 'utf8'), 'clean');
});

test('nontransient errors and other platforms never retry', async t => {
  const { scratch } = fixture(t);
  for (const [platform, code] of [['win32', 'EIO'], ['linux', 'EBUSY']]) {
    const denied = failure(code);
    let attempts = 0;
    await assert.rejects(scratch.cleanup({
      platform,
      wait: () => { assert.fail('unexpected retry'); },
      remove: () => {
        attempts++;
        throw denied;
      },
    }), error => error === denied);
    assert.equal(attempts, 1);
  }
  assert.equal(existsSync(scratch.path), true);
});

test('a replacement during the retry delay is never removed', async t => {
  const { parent, scratch } = fixture(t);
  const previous = join(parent, 'original');
  let attempts = 0;
  await assert.rejects(scratch.cleanup({
    platform: 'win32',
    wait: () => {
      renameSync(scratch.path, previous);
      mkdirSync(scratch.path);
      writeFileSync(join(scratch.path, 'replacement'), 'preserved');
    },
    remove: path => {
      attempts++;
      if (attempts === 1) throw failure('EBUSY');
      rmSync(path, { recursive: true });
    },
  }), /scratch identity changed/u);
  assert.equal(attempts, 1);
  assert.equal(readFileSync(join(scratch.path, 'replacement'), 'utf8'), 'preserved');
  assert.equal(readFileSync(join(previous, 'clean', 'result'), 'utf8'), 'clean');
});
