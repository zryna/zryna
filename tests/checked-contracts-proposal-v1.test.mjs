import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { registerActivationCases } from './checked-contracts-proposal-activation-cases.mjs';
import { checkGuardFixture } from './checked-contracts-proposal-guards.mjs';
import { checkFixture } from './checked-contracts-proposal-oracle.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');
const readJson = async (path) => JSON.parse(await read(path));
const fixtures = await readJson('spec/language/checked-contracts-proposal-v1-fixtures.json');
const byId = new Map(fixtures.cases.map((fixture) => [fixture.id, fixture]));

test('proposed contract version and supported host matrix are explicit', async () => {
  const proposal = await read('spec/language/CHECKED_CONTRACTS_PROPOSAL_V1.md');
  const migration = await read('docs/CHECKED_CONTRACTS_MIGRATION.md');
  assert.equal(fixtures.contract, 'zryna.checked-contracts.draft.v1');
  assert.equal(fixtures.status, 'proposed');
  assert.ok(proposal.includes(fixtures.contract));
  assert.match(migration, /\*\*Proposed[ .]/);
  assert.deepEqual(fixtures.hostTargets, {
    linux: ['javascript', 'webassembly', 'native'],
    win32: ['javascript', 'webassembly'],
  });
  assert.equal(fixtures.legacyNativeWindowsRun, 'ZRYNA-N4002');
  assert.equal(byId.size, fixtures.cases.length);
});

test('typed fixture predicates, stable first failures and UTF-8 source spans', async (t) => {
  for (const fixture of fixtures.cases) {
    await t.test(fixture.id, () => {
      const checked = checkFixture(fixture);
      assert.equal(checked.source, fixture.source);
      assert.equal(checked.diagnostic?.code, fixture.diagnostic?.code);
      if (fixture.diagnostic) {
        assert.deepEqual(checked.diagnostic, fixture.diagnostic);
        return;
      }
      assert.ok(fixture.observations.length > 0);
      for (const { input, visits, ...expected } of fixture.observations) {
        const { visits: actualVisits, ...actual } = checked.evaluate(input);
        assert.deepEqual(actual, expected, JSON.stringify(input));
        if (visits !== undefined) assert.equal(actualVisits, visits, JSON.stringify(input));
      }
    });
  }
});

test('malformed fixture tuples reject before a guard can be evaluated', () => {
  const cyclic = ['not'];
  cyclic.push(cyclic);
  for (const [expression, error] of [
    [['bool', 'false'], /Invalid fixture operand/],
    [['bool', true, false], /Wrong fixture arity/],
    [['int', '0'], /Invalid fixture operand/],
    [['int', 0, 'Cent'], /Wrong fixture arity/],
    [['eq', ['int', 0]], /Wrong fixture arity/],
    [['or', ['bool', true], ['not']], /Wrong fixture arity/],
    [['or', ['bool', true], ['constructor', ['int', 0], ['int', 0]]],
      /Unknown fixture operation/],
    [['unknown', ['int', 0], ['int', 0]], /Unknown fixture operation/],
    [cyclic, /Cyclic fixture expression/],
  ]) {
    assert.throws(() => checkFixture({ kind: 'requires', expression, bindings: {} }),
      { name: 'TypeError', message: error });
  }
  assert.throws(() => checkFixture({
    kind: 'requires', expression: ['ref', 'x'], bindings: { x: 'string' },
  }), /Invalid fixture binding type/);
});

test('fixture arguments must be exact canonical scalars for the declared checkpoint', () => {
  const checked = checkFixture({
    kind: 'requires',
    expression: ['or', ['ref', 'allowed'], ['eq', ['ref', 'value'], ['int', 0, 'second']]],
    bindings: { allowed: 'bool', value: 'i32@second' },
  });
  for (const value of [-2147483648, 2147483647, 0]) {
    assert.deepEqual(checked.evaluate({ allowed: true, value }), { pass: true, visits: 2 });
  }
  assert.equal(checked.evaluate({ allowed: false, value: 1 }).outcome,
    'zryna.trap.contract-precondition-v1');
  for (const value of [-2147483649, 2147483648, -0, 0.5, Infinity, NaN, '0', 0n, true]) {
    assert.throws(() => checked.evaluate({ allowed: true, value }),
      /Invalid fixture input for value/);
  }
  assert.throws(() => checked.evaluate({ allowed: 'false', value: 0 }),
    /Invalid fixture input for allowed/);
  assert.throws(() => checked.evaluate({ allowed: true }), /must match the declared bindings/);
  assert.throws(() => checked.evaluate({ allowed: true, value: 0, extra: 1 }),
    /must match the declared bindings/);
  assert.throws(() => checked.evaluate({ allowed: true, extra: 0 }),
    /Invalid fixture input for value/);
});

test('activation declarations require exact scalar types even at empty checkpoints', () => {
  const fixture = { entryBindings: {}, resultType: 'bool', requires: [], ensures: [], headers: [] };
  for (const overrides of [
    { entryBindings: { n: 'string' } },
    { resultType: 'i64' },
    { headers: [{ bindings: { counter: 'f64' }, expressions: [], maxVisits: 1 }] },
  ]) {
    assert.throws(() => checkGuardFixture({ ...fixture, ...overrides }), /Invalid fixture binding type/);
  }
  const checked = checkGuardFixture({
    ...fixture, entryBindings: { n: 'i32' }, resultType: 'i32@cent-usd',
    headers: [{ bindings: { counter: 'i32' }, expressions: [], maxVisits: 1 }],
  });
  const active = checked.start({ n: 0 });
  assert.deepEqual(active.entry, { pass: true, visits: 0 });
  assert.deepEqual(active.header(0, { counter: 9 }), { pass: true, visits: 0 });
  assert.deepEqual(active.finish(-2147483648), { pass: true, visits: 0 });
  assert.equal(active.scalarCopies, 1);
});

test('withdrawal order protects the wrapping body and withholds an invalid result', () => {
  const entry = checkFixture(byId.get('withdrawal-entry'));
  const exit = checkFixture(byId.get('withdrawal-return'));
  function withdraw(balance, amount, body) {
    const admitted = entry.evaluate({ balance, amount });
    if (!admitted.pass) return admitted.outcome;
    const result = body(balance, amount);
    const checked = exit.evaluate({ result });
    return checked.pass ? result : checked.outcome;
  }
  assert.equal(withdraw(10, 7, (a, b) => (a - b) | 0), 3);
  assert.equal(withdraw(7, 7, (a, b) => (a - b) | 0), 0);
  assert.equal(withdraw(2147483647, 0, (a, b) => (a - b) | 0), 2147483647);
  assert.equal(withdraw(7, 8, () => assert.fail('body reached after failed entry')),
    'zryna.trap.contract-precondition-v1');
  assert.equal(withdraw(10, 7, (a, b) => (b - a) | 0),
    'zryna.trap.contract-postcondition-v1');
  const bodyFailure = new Error('body failure');
  assert.throws(() => withdraw(10, 7, () => { throw bodyFailure; }), (value) => value === bodyFailure);
});

test('loop guard uses the initial and terminating header before the condition', () => {
  const guard = checkFixture(byId.get('lower-and-upper-bounds'));
  const trace = [];
  function header(i, condition) {
    trace.push('invariant ' + i);
    const checked = guard.evaluate({ i });
    if (!checked.pass) return checked.outcome;
    trace.push('condition ' + i);
    return condition();
  }
  assert.equal(header(-1, () => assert.fail('condition reached after failed invariant')),
    'zryna.trap.contract-invariant-v1');
  let i = 0;
  while (header(i, () => i < 2)) i += 1;
  assert.deepEqual(trace, [
    'invariant -1', 'invariant 0', 'condition 0', 'invariant 1', 'condition 1',
    'invariant 2', 'condition 2',
  ]);
  assert.equal(header(3, () => assert.fail('terminating condition reached after failed invariant')),
    'zryna.trap.contract-invariant-v1');
});

registerActivationCases(fixtures.guardOrder);

test('the inclusive expression-size and depth limits reject the first extra node', () => {
  const admit = (expression) => checkFixture({ kind: 'requires', expression, bindings: {} });
  const balanced = (depth) => depth === 1
    ? ['bool', true]
    : ['and', balanced(depth - 1), balanced(depth - 1)];
  const sixtyFour = ['not', balanced(6)];
  assert.equal(admit(sixtyFour).evaluate({}).visits, 64);
  const large = admit(['not', sixtyFour]);
  assert.equal(large.diagnostic.code, 'ZRYNA-K1004');
  const lastTrue = large.source.lastIndexOf('true');
  assert.equal(large.diagnostic.location.byte_start,
    Buffer.byteLength(large.source.slice(0, lastTrue)));

  const sixteenDeep = Array.from({ length: 15 }).reduce(
    (expression) => ['not', expression], ['bool', true],
  );
  assert.equal(admit(sixteenDeep).evaluate({}).visits, 16);
  assert.equal(admit(['not', sixteenDeep]).diagnostic.code, 'ZRYNA-K1004');

  const skipped = admit(['or', ['bool', true], sixtyFour]);
  assert.equal(skipped.diagnostic.code, 'ZRYNA-K1004');

  const unvisited = ['bool', true];
  Object.defineProperty(unvisited, 0, { get: () => assert.fail('rendered past the first excess') });
  const oversized = ['and', ['not', sixtyFour], unvisited];
  const firstExcess = admit(oversized);
  assert.equal(firstExcess.diagnostic.code, 'ZRYNA-K1004');
  const laterExcess = checkGuardFixture({
    entryBindings: {}, resultType: 'bool', requires: [oversized, sixtyFour, sixtyFour, sixtyFour, sixtyFour],
    ensures: [], headers: [],
  });
  assert.deepEqual(laterExcess.diagnostic, {
    ...firstExcess.diagnostic, kind: 'requires', predicate: 0,
  });

  const shared = Array.from({ length: 64 }).reduce(
    (expression) => ['and', expression, expression], ['bool', true],
  );
  const deep = admit(shared);
  assert.equal(deep.diagnostic.code, 'ZRYNA-K1004');
  assert.equal(deep.diagnostic.location.byte_start, Buffer.byteLength('// café\nrequires ') + 16);
  assert.equal(deep.diagnostic.location.byte_end, Buffer.byteLength(deep.source));
});

test('legacy profile observations remain pinned to their existing conformance owners', async () => {
  assert.deepEqual([...new Set(fixtures.legacy.map((row) => row.profile))],
    ['default', 'control-flow-v1', 'data-ownership-v1', 'bounded-generics-v1']);
  for (const row of fixtures.legacy) {
    const registry = await readJson(row.registry);
    const entry = registry[row.group].find((candidate) => (candidate.id ?? candidate.case) === row.id);
    assert.ok(entry, row.id);
    const valueOf = (value) => typeof value === 'object' ? value.value : value;
    const runs = entry.runs ?? [entry];
    const argumentValues = (run) => run.arguments.map(valueOf);
    const run = runs.find((candidate) =>
      JSON.stringify(argumentValues(candidate)) === JSON.stringify(row.arguments));
    assert.ok(run, row.id);
    assert.equal(valueOf(run.expected ?? run.i32), row.value, row.id);
  }
});
