import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkedPath, privateCheckout, removeOwned } from '../scripts/development-loop/source.mjs';
import { watch } from '../scripts/development-loop/workflow.mjs';

function compilerFixture(mode, trace, ready) {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = process.cwd();
  const stem = process.argv[process.argv.indexOf('--name') + 1];
  const bundle = path.join(root, '.zryna', 'out', stem + '.run');
  if (mode !== 'confirmed') {
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'retained'), 'possible owned output');
  }
  fs.appendFileSync(trace, JSON.stringify({ root, bundle }) + '\n');
  function reportFailure(code) {
    console.log(JSON.stringify({
      version: 1, ok: false, command: 'run', manifest: null, results: [],
      diagnostics: [{ code: 'TEST-FAILURE', severity: 'error' }],
    }));
    process.exitCode = code;
  }
  if (mode === 'confirmed') return reportFailure(5);
  const deadline = Date.now() + 3000;
  const wait = setInterval(() => {
    if (!fs.existsSync(ready) && Date.now() < deadline) return;
    clearInterval(wait);
    if (mode === 'signal') process.kill(process.pid, 'SIGTERM');
    else if (mode === 'exit-6') reportFailure(6);
    else process.exitCode = 1;
  }, 10);
}

function fixture(t, mode) {
  const parent = checkedPath(tmpdir(), true);
  const root = checkedPath(mkdtempSync(join(parent, 'devloop-test-')), true);
  const scope = 'inputs';
  const entry = scope + '/main.zry';
  const trace = join(root, 'runs.jsonl');
  const ready = join(root, 'queued');
  const source = join(root, entry);
  const runs = () => existsSync(trace)
    ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    : [];
  t.after(() => {
    for (const stage of new Set(runs().map(row => row.root))) removeOwned(parent, stage);
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, scope));
  const check = {
    format: 'zryna.native-check.v1', profile: 'control-flow-v1',
    graph: { entry, modules: [entry], revision: 'a'.repeat(64) },
    report: { schema_version: 2, diagnostics: [] },
  };
  writeFileSync(source, 'console.log(' + JSON.stringify(JSON.stringify(check)) + ');\n');
  writeFileSync(join(root, 'run'), '(' + compilerFixture.toString() + ')('
    + [mode, trace, ready].map(value => JSON.stringify(value)).join(', ') + ');\n');
  execFileSync('git', ['init', '--quiet', '--template='], { cwd: root, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '--', 'run'], { cwd: root, stdio: 'ignore', windowsHide: true });
  return {
    root, source, ready, runs,
    options: {
      scope, entry, interval: 20, target: 'javascript', exported: 'entry',
      args: [], checker: process.execPath, compiler: process.execPath,
    },
  };
}

for (const mode of ['exit-6', 'signal', 'unframed-exit']) {
  test('unconfirmed cleanup retains the stage after ' + mode, { timeout: 6000 }, async t => {
    const { root, source, ready, runs, options } = fixture(t, mode);
    const events = [];
    await assert.rejects(watch(root, options, event => {
      events.push(event);
      if (event.event === 'restart-started') appendFileSync(source, '\n// saved revision two\n');
      if (event.event === 'pending' && event.revision === 2) writeFileSync(ready, '');
    }, t.signal), { code: 'cleanup-unconfirmed' });

    assert.deepEqual(events.map(({ event, revision }) => [event, revision]), [
      ['pending', 1], ['checked', 1], ['restart-started', 1], ['pending', 2], ['restart-stop-unconfirmed', 1],
    ]);
    const started = runs();
    assert.equal(started.length, 1);
    assert.equal(readFileSync(join(started[0].bundle, 'retained'), 'utf8'), 'possible owned output');
  });
}

test('cancelling watch during an interrupted cold check reports cancellation', { timeout: 6000 }, async t => {
  const { root, source, ready, options } = fixture(t, 'confirmed');
  const stopped = join(root, 'stop-checker');
  writeFileSync(source, `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(ready)}, '');
    const deadline = Date.now() + 3000;
    const wait = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(stopped)})) process.kill(process.pid, 'SIGTERM');
      else if (Date.now() >= deadline) clearInterval(wait);
    }, 10);
  `);
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, t.signal]);
  const interrupt = setInterval(() => {
    if (!existsSync(ready)) return;
    clearInterval(interrupt);
    stop.abort();
    writeFileSync(stopped, '');
  }, 10);
  t.after(() => clearInterval(interrupt));

  const events = [];
  assert.equal(await watch(root, { ...options, target: undefined }, event => events.push(event), signal), 130);
  assert.deepEqual(events.map(event => event.event), ['pending', 'cancelled']);
});

test('confirmed compiler failure permits a later restart and normal cleanup', { timeout: 6000 }, async t => {
  const { root, source, runs, options } = fixture(t, 'confirmed');
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, t.signal]);
  const events = [];
  assert.equal(await watch(root, options, event => {
    events.push(event);
    if (event.event === 'restart-failed' && event.revision === 1) appendFileSync(source, '\n// next save\n');
    if (event.event === 'restart-failed' && event.revision === 2) stop.abort();
  }, signal), 130);

  assert.deepEqual(events.filter(row => row.event === 'restart-stopped')
    .map(({ revision, current }) => [revision, current]), [[1, true], [2, true]]);
  assert.equal(events.at(-1).event, 'cancelled');
  const started = runs();
  assert.equal(started.length, 2);
  assert.equal(started[0].root, started[1].root);
  assert.equal(existsSync(started[0].root), false);
});

test('private checkout copies tracked files with shared and nested parent directories', t => {
  const { root, options } = fixture(t, 'confirmed');
  const files = ['assets/a.txt', 'assets/b.txt', 'assets/nested/a.txt', 'assets/nested/b.txt'];
  for (const relative of files) {
    const location = join(root, relative);
    mkdirSync(dirname(location), { recursive: true });
    writeFileSync(location, relative);
  }
  execFileSync('git', ['add', '--', 'assets'], { cwd: root, stdio: 'ignore', windowsHide: true });
  const stage = privateCheckout(root, options.scope);
  t.after(() => stage.close());
  assert.deepEqual(files.map(relative => readFileSync(join(stage.root, relative), 'utf8')), files);
});
