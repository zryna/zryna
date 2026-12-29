import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [compilerArgument] = process.argv.slice(2);
assert(process.argv.length === 3 && isAbsolute(compilerArgument),
  'pass the absolute path of a trusted, locally built zryna executable');
const compiler = realpathSync(compilerArgument);
assert(statSync(compiler).isFile());
assert(['linux', 'win32'].includes(process.platform) && process.arch === 'x64',
  'these fixtures run on the supported x86-64 Linux and Windows hosts');
const portable = ['javascript', 'webassembly'];
const targetSets = process.platform === 'linux'
  ? [['all', [...portable, 'native']]]
  : portable.map(target => [target, [target]]);

const returned = (type, value) => ({ kind: 'returned', value: { type, value } });
const bounds = { kind: 'trapped', code: 'zryna.trap.bounds-v1' };
const scalar = 'control-flow-v1';
const ownership = 'data-ownership-v1';
const scalarSource = 'tests/bounded-arithmetic-fixtures/scalar.zry';
const ownershipSource = (file) => 'tests/m3-fixtures/conformance/' + file + '.zry';
const withdrawalWitness = [1, 0];
const signedMin = -2_147_483_648;
const signedMax = 2_147_483_647;
const fixtures = [
  [scalar, scalarSource, 'withdraw', [10, 7], returned('i32', 3)],
  [scalar, scalarSource, 'withdraw', [7, 7], returned('i32', 0)],
  [scalar, scalarSource, 'withdraw', withdrawalWitness, returned('i32', 1)],
  [scalar, scalarSource, 'reversed', withdrawalWitness, returned('i32', -1)],
  [scalar, scalarSource, 'withdrawalMatches', [], returned('i32', 66)],
  [scalar, scalarSource, 'wraps', [signedMax], returned('i32', signedMin)],
  [scalar, scalarSource, 'wrapsSubtract', [signedMin], returned('i32', signedMax)],
  [scalar, scalarSource, 'wrapsNegate', [signedMin], returned('i32', signedMin)],
  [scalar, scalarSource, 'wrapsMultiply', [signedMax, signedMax], returned('i32', 1)],
  [scalar, scalarSource, 'inRange', [-1, 3], returned('bool', false)],
  [scalar, scalarSource, 'inRange', [0, 0], returned('bool', false)],
  [scalar, scalarSource, 'inRange', [2, 3], returned('bool', true)],
  [scalar, scalarSource, 'inRange', [3, 3], returned('bool', false)],
  [scalar, scalarSource, 'inRange', [signedMin, signedMax], returned('bool', false)],
  [scalar, scalarSource, 'inRange', [signedMax - 1, signedMax], returned('bool', true)],
  [scalar, scalarSource, 'inRange', [signedMax, signedMax], returned('bool', false)],
  [ownership, ownershipSource('array'), 'score', [], returned('i32', 829)],
  [ownership, ownershipSource('bounds'), 'score', [-1], bounds],
  [ownership, ownershipSource('bounds'), 'score', [0], returned('i32', 7)],
  [ownership, ownershipSource('bounds'), 'score', [1], returned('i32', 9)],
  [ownership, ownershipSource('bounds'), 'score', [2], bounds],
];

const workspace = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const outputDir = join(workspace, '.zryna', 'out');
const prefix = 'bounded_' + randomUUID().replaceAll('-', '') + '_';
const attempted = [];

function invoke([profile, file, exported, args], target, labelStem) {
  const name = prefix + labelStem;
  const bundle = join(outputDir, name + '.run');
  assert.equal(existsSync(bundle), false, name);
  attempted.push(bundle);
  const run = spawnSync(compiler, [
    'run', file, '--root', workspace, '--profile', profile, '--provider', 'native',
    '--target', target, '--export', exported, ...args.map(value => '--arg=i32:' + value),
    '--name', name, '--node', process.execPath, '--json',
  ], {
    cwd: workspace, encoding: 'utf8', shell: false, windowsHide: true,
    timeout: 60_000, maxBuffer: 1_048_576,
  });
  const label = profile + '/' + exported + '/' + JSON.stringify(args) + '/' + target;
  assert.ifError(run.error);
  assert.equal(run.signal, null, label);
  let response;
  try {
    response = JSON.parse(run.stdout);
  } catch (error) {
    throw new Error(label + ' returned invalid JSON: ' + run.stderr, { cause: error });
  }
  return { bundle, label, response, status: run.status };
}

try {
  let observations = 0;
  fixtures.forEach((fixture, index) => {
    for (const [selection, targets] of targetSets) {
      const { label, response, status } = invoke(fixture, selection, index + '_' + selection);
      assert.equal(status, 0, label + ' ' + JSON.stringify(response.diagnostics));
      assert.equal(response.ok, true, label);
      assert.deepEqual(response.results, targets.map(target => ({ target, outcome: fixture[4] })), label);
      observations += targets.length;
    }
  });
  let rejections = 0;
  if (process.platform === 'win32') {
    for (const target of ['native', 'all']) {
      const { bundle, label, response, status } = invoke(fixtures[0], target, 'windows_' + target);
      assert.equal(status, 4, label);
      assert.equal(response.manifest, null, label);
      assert.deepEqual(response.results, [], label);
      assert.equal(response.diagnostics[0]?.code, 'ZRYNA-N4002', label);
      assert.equal(existsSync(bundle), false, label);
      rejections += 1;
    }
  }
  process.stdout.write('Matched ' + observations + ' typed observations and ' + rejections
    + ' native-host rejections on ' + process.platform + '.\n');
} finally {
  for (const bundle of attempted) {
    if (existsSync(bundle)) {
      const actual = realpathSync(bundle);
      assert.equal(actual, bundle);
      assert.equal(dirname(actual), outputDir);
      rmSync(actual, { recursive: true });
    }
  }
}
