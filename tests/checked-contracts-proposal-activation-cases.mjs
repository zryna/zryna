import assert from 'node:assert/strict';
import test from 'node:test';

import { checkGuardFixture } from './checked-contracts-proposal-guards.mjs';

export function registerActivationCases(guardOrder) {
  test('each checkpoint stops at its first false or undefined predicate in source order', () => {
    const checked = checkGuardFixture(guardOrder);
    const entry = { permitted: false, zero: 0 };
    for (const [kind, input, header, reason, predicate, visits] of [
      ['requires', entry, undefined, 'precondition', 1, 2],
      ['requires', { ...entry, permitted: true }, undefined, 'divide-by-zero', 2, 6],
      ['ensures', { ...entry, result: false }, undefined, 'divide-by-zero', 1, 5],
      ['invariant', { ...entry, inside: false }, 0, 'invariant', 1, 2],
    ]) {
      const observed = checked.evaluateCheckpoint(kind, input, header);
      assert.equal(observed.outcome, 'zryna.trap.contract-' + reason + '-v1');
      assert.equal(observed.predicate, predicate);
      assert.equal(observed.visits, visits);
    }
  });

  test('the full guard budget includes final headers and visits across nested iterations', () => {
    const bindings = (prefix) => Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [prefix + index, 'bool']),
    );
    const reference = (name) => ['ref', name];
    const fullPredicate = (scope) => {
      const leaves = Object.keys(scope).map(reference);
      while (leaves.length < 31) leaves.push(['bool', true]);
      leaves.push(['bool', false]);
      const combine = (terms) => {
        if (terms.length === 1) return terms[0];
        const half = terms.length / 2;
        return ['and', combine(terms.slice(0, half)), combine(terms.slice(half))];
      };
      return ['not', combine(leaves)];
    };
    const four = (scope) => Array.from({ length: 4 }, () => fullPredicate(scope));
    const entryBindings = bindings('arg');
    const returned = { ...entryBindings, result: 'bool' };
    const headers = [6, 26].map((maxVisits, index) => {
      const locals = bindings('local' + index + '_');
      return { bindings: locals, expressions: four({ ...entryBindings, ...locals }), maxVisits };
    });
    const fixture = {
      entryBindings, requires: four(entryBindings), ensures: four(returned), resultType: 'bool', headers,
    };
    const checked = checkGuardFixture(fixture);
    const allTrue = (scope) => Object.fromEntries(Object.keys(scope).map((name) => [name, true]));
    const activation = checked.start(allTrue(entryBindings));
    assert.equal(activation.scalarCopies, 8);
    let visits = 0;
    const record = (outcome) => {
      assert.deepEqual(outcome, { pass: true, visits: 256 });
      visits += outcome.visits;
    };
    record(activation.entry);
    for (let outer = 0; ; outer += 1) {
      record(activation.header(0, allTrue(headers[0].bindings)));
      if (outer === 5) break;
      for (let inner = 0; ; inner += 1) {
        record(activation.header(1, allTrue(headers[1].bindings)));
        if (inner === (outer === 4 ? 5 : 4)) break;
      }
    }
    record(activation.finish(true));
    assert.equal(visits, 8704);
    assert.equal(activation.scalarCopies, 265);

    for (const kind of ['requires', 'ensures']) {
      const opened = { ...fixture, [kind]: [...fixture[kind], ['bool', true]] };
      assert.deepEqual(checkGuardFixture(opened).diagnostic,
        { code: 'ZRYNA-K1004', kind, predicate: 4 });
    }
    const rejectHeader = (next, expected) => assert.deepEqual(
      checkGuardFixture({ ...fixture, headers: next }).diagnostic,
      { code: 'ZRYNA-K1004', kind: 'invariant', ...expected },
    );
    const [outer, inner] = headers;
    rejectHeader([outer, { ...inner, expressions: [...inner.expressions, ['bool', true]] }],
      { header: 1, predicate: 4 });
    rejectHeader([...headers, { ...inner, maxVisits: 0 }], { header: 2 });
    rejectHeader([outer, { ...inner, maxVisits: 27 }], { header: 1 });
    rejectHeader([outer, { ...inner, maxVisits: null }], { header: 1 });

    const overEntry = checkGuardFixture({
      ...fixture, entryBindings: { ...entryBindings, extra: 'bool' },
      ensures: [['or', ['bool', true], reference('extra')]],
    }).diagnostic;
    assert.deepEqual(overEntry, {
      code: 'ZRYNA-K1004', kind: 'ensures', predicate: 0,
      location: { kind: 'source', path: 'fixtures/contracts.zry', byte_start: 26, byte_end: 31 },
    });
    const overHeader = checkGuardFixture({
      ...fixture,
      headers: [outer, {
        ...inner, bindings: { ...inner.bindings, extra: 'bool' },
        expressions: [inner.expressions[0], reference('extra')],
      }],
    }).diagnostic;
    assert.deepEqual(overHeader, {
      code: 'ZRYNA-K1004', kind: 'invariant', header: 1, predicate: 1,
      location: { kind: 'source', path: 'fixtures/contracts.zry', byte_start: 19, byte_end: 24 },
    });
  });

  test('guards capture referenced scalars once while validating the full input shape', () => {
    const unused = Object.fromEntries(Array.from({ length: 12 }, (_, index) => ['unused' + index, 'i32']));
    const values = Object.fromEntries(Object.keys(unused).map(name => [name, 0]));
    const expected = ['ref', 'expected'];
    const fixture = checkGuardFixture({
      entryBindings: { ...unused, expected: 'i32' }, resultType: 'i32',
      requires: [['ge', expected, ['int', 0]], ['le', expected, ['int', 10]]],
      ensures: [['eq', expected, ['ref', 'result']]],
      headers: [{ bindings: { ...unused, index: 'i32' }, expressions: [
        ['ge', ['ref', 'index'], ['int', 0]], ['le', ['ref', 'index'], expected],
      ], maxVisits: 2 }],
    });
    assert.throws(() => fixture.start({ ...values, unused0: '0', expected: 7 }), /Invalid fixture input/);
    const entry = { ...values, expected: 7 };
    const activation = fixture.start(entry);
    assert.equal(activation.entry.pass, true);
    assert.equal(activation.scalarCopies, 1);
    entry.expected = 0;
    for (const index of [1, 2]) {
      assert.equal(activation.header(0, { ...values, index }).pass, true);
      assert.equal(activation.scalarCopies, index + 1);
    }
    assert.equal(activation.finish(7).pass, true);
    assert.equal(activation.scalarCopies, 4);
  });

  test('an activation reuses its entry values and rejects visits beyond its declared bound', () => {
    const original = { allowed: true };
    const allowed = ['ref', 'allowed'];
    const fixture = checkGuardFixture({
      entryBindings: { allowed: 'bool' }, resultType: 'bool', requires: [allowed],
      ensures: [['eq', allowed, ['ref', 'result']]],
      headers: [{ bindings: {}, expressions: [allowed], maxVisits: 32 }],
    });
    const active = fixture.start(original);
    original.allowed = false;
    assert.equal(active.entry.pass, true);
    assert.equal(active.header(0, {}).pass, true);
    assert.equal(active.finish(true).pass, true);
    assert.throws(() => active.finish(true), /activation is closed/);

    const rejected = fixture.start(original);
    assert.equal(rejected.entry.outcome, 'zryna.trap.contract-precondition-v1');
    assert.throws(() => rejected.header(0, {}), /activation is closed/);
    assert.throws(() => rejected.finish(true), /activation is closed/);

    const bounded = fixture.start({ allowed: true });
    for (let visit = 0; visit < 32; visit += 1) assert.equal(bounded.header(0, {}).pass, true);
    assert.throws(() => bounded.header(0, {}), /visit is outside its declared bound/);
    assert.throws(() => bounded.finish(true), /activation is closed/);
  });
}
