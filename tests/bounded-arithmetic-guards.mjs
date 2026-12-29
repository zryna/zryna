import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [compilerPath] = process.argv.slice(2);
assert(process.argv.length === 3 && isAbsolute(compilerPath),
  'pass the absolute path of a trusted, locally built zryna executable');
const compiler = realpathSync(compilerPath);
assert(lstatSync(compiler).isFile());
assert(['linux', 'win32'].includes(process.platform) && process.arch === 'x64',
  'these fixtures run on the supported x86-64 Linux and Windows hosts');

const workspace = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const output = join(workspace, '.zryna', 'out');
const source = 'tests/bounded-arithmetic-fixtures/guards.zry';
const prefix = 'guards_' + randomUUID().replaceAll('-', '');
const portable = ['javascript', 'webassembly'];
const selections = process.platform === 'linux'
  ? [['all', [...portable, 'native']]] : portable.map(target => [target, [target]]);

const min = -2_147_483_648;
const max = 2_147_483_647;
// The verdicts and admitted arithmetic results are fixed independently of the compiler.
const cases = [
  ['divisionAllowed', [0, 0], false],
  ['divisionAllowed', [min, 0], false],
  ['divisionAllowed', [min, -1], false],
  ['divisionAllowed', [min, 1], true],
  ['divisionAllowed', [min + 1, -1], true],
  ['divisionAllowed', [7, -2], true],
  ['guardedAddition', [max, 1, min], 0],
  ['guardedAddition', [min, -1, max], 0],
  ['guardedAddition', [max - 1, 1, max], 1],
  ['guardedAddition', [min + 1, -1, min], 1],
  ['guardedAddition', [0, min, min], 1],
  ['guardedAddition', [max, min, -1], 1],
  ['guardedAddition', [min, 0, min], 1],
  ['guardedAddition', [1, 2, 4], 2],
  ['guardedWithdrawal', [5, 6, -1], 0],
  ['guardedWithdrawal', [0, -1, 1], 0],
  ['guardedWithdrawal', [-1, 0, -1], 0],
  ['guardedWithdrawal', [7, 7, 0], 1],
  ['guardedWithdrawal', [10, 7, 3], 1],
  ['indexAllowed', [-1, max], false],
  ['indexAllowed', [0, 0], false],
  ['indexAllowed', [max - 1, max], true],
  ['indexAllowed', [max, max], false],
];

function verify([name, args, value], selection, targets, index) {
  const stem = prefix + '_' + index + '_' + selection;
  const manifest = '.zryna/out/' + stem + '.run/zryna-manifest-v2.json';
  const bundle = join(output, stem + '.run');
  const label = name + '[' + args.join(', ') + '] on ' + selection;
  assert.equal(existsSync(bundle), false, label);
  const run = spawnSync(compiler, [
    'run', source, '--root', workspace, '--profile', 'control-flow-v1', '--provider', 'native',
    '--target', selection, '--export', name, ...args.map(arg => '--arg=i32:' + arg),
    '--name', stem, '--node', process.execPath, '--json',
  ], {
    cwd: workspace, encoding: 'utf8', shell: false, windowsHide: true,
    timeout: 60_000, maxBuffer: 1_048_576,
    env: { ...process.env, CARGO_NET_OFFLINE: 'true' },
  });
  assert.ifError(run.error);
  assert.equal(run.signal, null, label + ' closed without confirming cleanup');
  assert(Number.isInteger(run.status) && run.status >= 0 && run.status < 6,
    label + ' closed without confirming cleanup');
  let response;
  try {
    response = JSON.parse(run.stdout);
  } catch (cause) {
    throw new Error(label + ' returned invalid JSON', { cause });
  }
  assert(response?.version === 1 && response.command === 'run' && response.ok === (run.status === 0)
    && Array.isArray(response.diagnostics), label + ' returned an invalid run response');

  try {
    assert.equal(run.status, 0, label + ': ' + JSON.stringify(response.diagnostics));
    assert.equal(response.manifest, manifest, label);
    const type = typeof value === 'boolean' ? 'bool' : 'i32';
    const outcome = { kind: 'returned', value: { type, value } };
    assert.deepEqual(response.results, targets.map(target => ({ target, outcome })), label);
  } finally {
    if (existsSync(bundle)) {
      assert.equal(realpathSync(output), output);
      assert.equal(realpathSync(bundle), bundle);
      assert(lstatSync(bundle).isDirectory());
      rmSync(bundle, { recursive: true });
    }
  }
}

let observations = 0;
for (const [index, fixture] of cases.entries()) {
  for (const [selection, targets] of selections) {
    verify(fixture, selection, targets, index);
    observations += targets.length;
  }
}
process.stdout.write('Matched ' + observations + ' typed guard observations on ' + process.platform + '.\n');
