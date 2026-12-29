import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import { snapshot } from '../scripts/stability-gates/source.mjs';
import {
  assertCollectorInterruption, assertFirstCollectorGate, prepareCollectorFixture,
} from './stability-gates-fixtures/collector.mjs';
import { assertForcedCollectorStop } from './stability-gates-fixtures/forced-collector.mjs';

const workRoot = process.env.ZRYNA_WINDOWS_CONSOLE_FIXTURE_ROOT;
const pwsh = process.env.ZRYNA_WINDOWS_CONSOLE_PWSH;

function requirePrivateRoot(root) {
  const check = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = Get-Acl -LiteralPath $env:ZRYNA_WINDOWS_CONSOLE_FIXTURE_ROOT
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
      [Security.AccessControl.InheritanceFlags]::ObjectInherit
    if (-not $acl.AreAccessRulesProtected -or
        $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $identity -or
        $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $identity -or
        $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
        $rules[0].InheritanceFlags -ne $inheritance -or
        $rules[0].PropagationFlags -ne 'None') {
        throw 'The root must have one inheritable full-control rule for its current owner.'
    }
  `], { cwd: root, env: { ...process.env, ZRYNA_WINDOWS_CONSOLE_FIXTURE_ROOT: root },
    shell: false, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 5_000, maxBuffer: 8 * 1024 });
  assert.ifError(check.error);
  assert.equal(check.status, 0, check.stderr);
}

function exerciseConsole(t, mode) {
  const collector = mode !== 'Executor';
  const forced = mode === 'ForceCollector';
  assert.equal(process.arch, 'x64', 'native Windows x64 fixture');
  assert.equal(process.version, 'v22.22.1', 'select the repository-pinned Windows Node');
  assert(pwsh && isAbsolute(pwsh) && basename(pwsh).toLowerCase() === 'pwsh.exe',
    'select an absolute native PowerShell executable');
  assert(/^D:\\.+/iu.test(workRoot), 'select an owned, non-root directory on D:');
  const root = realpathSync(workRoot);
  assert.equal(root, resolve(workRoot), 'select an exact direct fixture directory');
  assert(lstatSync(root).isDirectory());
  requirePrivateRoot(root);
  const inherited = mkdtempSync(join(root, 'inherited-acl-'));
  try {
    assert.throws(() => requirePrivateRoot(inherited), /one inheritable full-control rule/);
  } finally {
    rmdirSync(inherited);
  }
  const directory = mkdtempSync(join(root, 'console-418-'));
  const checkedDirectory = () => {
    assert.equal(dirname(directory), root);
    assert.equal(realpathSync(directory), directory, 'fixture directory changed');
  };
  checkedDirectory();
  writeFileSync(join(directory, 'private-console.fixture'), '', { flag: 'wx' });

  const fixture = join(directory, 'windows-console.ps1');
  const treeFixture = join(directory, 'owned-tree.mjs');
  for (const file of ['windows-console.ps1', 'owned-tree.mjs']) {
    copyFileSync(new URL(`./stability-gates-fixtures/${file}`, import.meta.url), join(directory, file));
  }
  const repository = join(directory, 'source');
  const evidence = join(directory, 'evidence');
  const trace = join(directory, 'lifetime.jsonl');
  if (collector) {
    copyFileSync(new URL('./stability-gates-fixtures/probe.cjs', import.meta.url), join(directory, 'probe.cjs'));
    prepareCollectorFixture(repository, treeFixture, join(directory, 'ready.json'));
  } else {
    mkdirSync(join(directory, 'gate'));
    for (const file of ['process.mjs', 'input.mjs', 'interruption.mjs', 'linux-tree.mjs']) {
      copyFileSync(new URL(`../scripts/stability-gates/${file}`, import.meta.url), join(directory, 'gate', file));
    }
  }
  const sourceBefore = forced ? snapshot(repository) : null;
  const environment = { ...process.env, TEMP: directory, TMP: directory, TMPDIR: directory };
  if (collector) environment.ZRYNA_STABILITY_FIXTURE_TRACE = trace;
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_CHANNEL_FD', 'NODE_TEST_CONTEXT']) {
    delete environment[key];
  }

  let closed = false;
  try {
    const result = spawnSync(pwsh, [
      '-NoProfile', '-NonInteractive', '-File', fixture,
      '-Node', process.execPath, '-Directory', directory, '-Mode', mode,
    ], { cwd: directory, env: environment, shell: false, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: collector ? 60_000 : 32_000, maxBuffer: 32 * 1024 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const prefix = 'ZRYNA-418-CONSOLE-OBSERVATION ';
    const summaries = result.stdout.split(/\r?\n/).filter(line => line.startsWith(prefix));
    assert.equal(summaries.length, 1, 'one private job observation');
    const observation = JSON.parse(summaries[0].slice(prefix.length));
    assert.equal(observation.mode, mode);
    if (forced) {
      assertForcedCollectorStop(repository, evidence, trace, sourceBefore, observation);
      t.diagnostic(
        `Forced collector exit ${observation.exitCode}, members before stop ${observation.activeBeforeInput}, ` +
        `after collector exit ${observation.activeAfterCollectorExit}, after job stop ${observation.activeAfterExit}`);
      closed = true;
      return;
    }
    assert.equal(observation.exitCode, 130);
    assert(observation.activeBeforeInput >= 3);
    assert.equal(observation.activeAfterExit, 0);
    let outcome;
    if (collector) {
      const interrupted = assertCollectorInterruption(repository, evidence, 'SIGINT');
      outcome = interrupted.observation;
      assertFirstCollectorGate(repository, trace, interrupted.gate);
    } else {
      outcome = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'));
      assert.equal(outcome.signal, 'SIGINT');
      assert.equal(outcome.exitCode, null);
      assert.equal(outcome.error, 'ECANCELED');
      assert(outcome.elapsedMs > 0 && outcome.elapsedMs < 15_000);
      assert.deepEqual(outcome.after, outcome.before);
    }
    t.diagnostic(
      `Ctrl+C: ${outcome.signal}/${outcome.error}, runner exit ${observation.exitCode}, ` +
      `job members before input ${observation.activeBeforeInput}, after exit ${observation.activeAfterExit}`);
    closed = true;
  } finally {
    if (closed) {
      checkedDirectory();
      rmSync(directory, { recursive: true });
    } else {
      t.diagnostic('Preserved the private test directory after an incomplete or unverified run.');
    }
  }
}

test('private Windows pseudoconsole Ctrl+C cancels the owned stability process tree', {
  skip: process.platform !== 'win32' || !workRoot,
  timeout: 50_000,
}, t => exerciseConsole(t, 'Executor'));

test('private Windows pseudoconsole Ctrl+C preserves only interrupted collector evidence', {
  skip: process.platform !== 'win32' || !workRoot,
  timeout: 75_000,
}, t => exerciseConsole(t, 'Collector'));

test('private Windows Job force termination leaves only incomplete collector evidence', {
  skip: process.platform !== 'win32' || !workRoot || process.env.ZRYNA_WINDOWS_FORCE_TERMINATION !== '1',
  timeout: 75_000,
}, t => exerciseConsole(t, 'ForceCollector'));
