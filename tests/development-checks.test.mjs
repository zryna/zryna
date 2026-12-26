import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { check, commands } from '../scripts/dev/check.mjs';
import { observe } from '../scripts/dev/ci.mjs';

const sha = '7'.repeat(40);
const record = {
  id: 11, event: 'pull_request', head_sha: sha, status: 'completed', conclusion: 'success', run_attempt: 2,
  repository: { full_name: 'zryna/zryna' }, path: '.github/workflows/ci.yml',
};
const pending = { ...record, status: 'in_progress', conclusion: null };
const project = { nodes: new Map([['example', {}]]) };

test('quiet waiting returns the exact run outcome without repeating work', async () => {
  const sleeps = [];
  let calls = 0;
  const result = await observe('.', 11, { sha, wait: 180 }, {
    now: () => sleeps.reduce((a, b) => a + b, 0),
    sleep: ms => sleeps.push(ms),
    read: id => {
      assert.equal(id, 11);
      calls++;
      if (calls === 1) throw new Error('temporary outage');
      return calls === 2 ? pending : record;
    },
  });
  assert.equal(result.exit, 0);
  assert.equal(result.attempt, 2);
  assert.deepEqual(sleeps, [60_000, 60_000]);
  assert.equal(calls, 3);
});

test('pending, failure, cancellation and timeout are distinct from success', async () => {
  for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out']) {
    const result = await observe('.', 11, { sha }, { read: () => ({ ...record, conclusion }) });
    assert.equal(result.exit, 1);
    assert.equal(result.conclusion, conclusion);
  }
  assert.equal((await observe('.', 11, { sha }, { read: () => pending })).exit, 3);
  let elapsed = 0;
  const result = await observe('.', 11, { sha, wait: 70 }, {
    now: () => elapsed, read: () => pending, sleep: ms => { elapsed += ms; },
  });
  assert.equal(result.exit, 124);
  assert.equal(elapsed, 65_000);
});

test('a short wait rechecks the run and validates the requested attempt', async () => {
  let elapsed = 0;
  const read = () => elapsed ? record : pending;
  const result = await observe('.', 11, { sha, wait: 10 }, {
    now: () => elapsed, read, sleep: ms => { elapsed += ms; },
  });
  assert.equal(result.exit, 0);
  assert.equal(result.event, 'pull_request');
  assert(elapsed > 0 && elapsed < 10000);
  await assert.rejects(observe('.', 11, { sha, attempt: 1 }, { read }), /attempt/);
});

test('the wrong workflow, repository, revision, run or response cannot pass', async () => {
  for (const change of [
    { head_sha: '1'.repeat(40) }, { path: 'other' }, { repository: {} }, { id: 12 },
    { run_attempt: -1 }, { status: 'running' }, { status: 'queued' }, { conclusion: null },
  ]) {
    await assert.rejects(observe('.', 11, { sha }, { read: () => ({ ...record, ...change }) }));
  }
  await assert.rejects(observe('.', 11, { sha }, { read: () => { throw new Error(); } }), /unavailable/);
});

test('only fixed checks or a registered package can run', () => {
  assert.throws(() => commands(project.nodes, '../other'));
  assert.throws(() => commands(project.nodes, '--all'));
  assert.deepEqual(commands(project.nodes, 'example'), [['cargo', 'test', '--locked', '-p', 'example']]);
  assert.deepEqual(commands(project.nodes, 'all'), [
    [process.execPath, 'scripts/run-preflight.mjs'],
    [process.execPath, 'scripts/run-m0-conformance.mjs'],
  ]);
});

test('long temporary paths fail before Linux driver checks and leave other packages usable', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'long-temporary-directory-for-development-'));
  const original = process.env.TMPDIR;
  t.after(() => {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
    rmSync(parent, { recursive: true, force: true });
  });
  process.env.TMPDIR = parent;
  const workspace = { ...project, nodes: new Set(['example', 'zryna-driver']) };
  let launches = 0;
  const run = () => { launches++; return { exit: 0 }; };
  for (const choice of ['all', 'preflight', 'm0', 'zryna-driver']) {
    const result = check(workspace, choice, false, run);
    if (process.platform === 'linux') await assert.rejects(result, /socket.*TMPDIR/);
    else assert.equal((await result).exit, 0);
  }
  assert.equal(launches, process.platform === 'linux' ? 0 : 5);
  assert.equal((await check(workspace, 'example', false, run)).exit, 0);
  assert.deepEqual(readdirSync(parent), []);
});

test('temporary output is reused for a batch and removed on success or failure', async () => {
  for (const exit of [0, 9]) {
    let work;
    const result = await check(project, 'all', false, (_step, _root, env) => {
      if (!work) {
        work = env.TMPDIR;
        assert.equal(join(work, 'target'), env.CARGO_TARGET_DIR);
        assert.equal(env.CARGO_BUILD_BUILD_DIR, env.CARGO_TARGET_DIR);
        assert.equal(env.CARGO_BUILD_TARGET_DIR, env.CARGO_TARGET_DIR);
        mkdirSync(env.CARGO_TARGET_DIR);
        writeFileSync(join(work, 'target', 'sample'), 'sample');
      } else assert.equal(env.TMPDIR, work);
      return { exit };
    });
    assert.equal(result.exit, exit);
    assert.equal(result.checks.length, exit ? 1 : 2);
    assert.equal(existsSync(work), false);
  }
});

test('an interrupt waits for the current step and prevents the next one', async () => {
  let work;
  const result = await check(project, 'all', false, async (_step, _root, env) => {
    work = env.TMPDIR;
    process.emit('SIGINT');
    await Promise.resolve();
    assert(existsSync(work));
    return { exit: 0 };
  });
  assert.equal(result.exit, 130);
  assert.equal(result.checks.length, 1);
  assert(!existsSync(work));
});

test('a rejected launch cleans scratch, a substituted directory is preserved', async t => {
  let path;
  await assert.rejects(check(project, 'm0', false, (_step, _root, env) => {
    path = env.TMPDIR;
    throw new Error('launch failed');
  }), /launch failed/);
  assert(!existsSync(path));
  await assert.rejects(check(project, 'm0', false, (_step, _root, env) => {
    path = env.TMPDIR;
    renameSync(path, path + '.saved');
    t.after(() => rmSync(path + '.saved', { recursive: true }));
    mkdirSync(path);
    t.after(() => rmSync(path, { recursive: true }));
    writeFileSync(join(path, 'foreign'), 'preserve');
    return { exit: 0 };
  }), /cleanup refused/);
  assert(existsSync(join(path, 'foreign')));
});

test('invalid command arguments stop before invoking a check or hosted lookup', () => {
  const cli = fileURLToPath(new URL('../scripts/dev.mjs', import.meta.url));
  for (const args of [
    ['ci', '11', '--sha', 'HEAD'], ['ci', '0'], ['ci', '1', '--wait', '-1'],
    ['context', 'x', '--tokens', '255'], ['context', 'x', '--tokens', '500', '--tokens', '500'],
    ['context', 'x', '--unknown'], ['check', 'all', 'extra'], ['check', 'shell'],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error, 'development');
  }
});
