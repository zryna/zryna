import { checkFixture, normalizeFixtureBindings, snapshotInput } from './checked-contracts-proposal-oracle.mjs';

function limit(site) {
  return { diagnostic: { code: 'ZRYNA-K1004', ...site } };
}

function* checkpoints({ entryBindings, resultType, requires, ensures, headers }) {
  yield { kind: 'requires', expressions: requires, bindings: entryBindings };
  yield { kind: 'ensures', expressions: ensures, bindings: { ...entryBindings, result: resultType } };
  for (const [header, { bindings, expressions, maxVisits }] of headers.entries()) {
    yield { kind: 'invariant', header, expressions, maxVisits, locals: bindings };
  }
}

export function checkGuardFixture(fixture) {
  const entryBindings = normalizeFixtureBindings(fixture.entryBindings);
  const { result: resultType } = normalizeFixtureBindings({ result: fixture.resultType });
  const scopes = [];
  const entryCaptures = new Set();
  const resultCapture = new Set(['result']);
  let headerVisits = 0;
  let firstDiagnostic;
  for (const scope of checkpoints({ ...fixture, entryBindings, resultType })) {
    const { kind, header, expressions, maxVisits } = scope;
    const site = header === undefined ? { kind } : { kind, header };
    const capturedLocals = new Set();
    scope.localCaptures = capturedLocals;
    scope.captures = new Set();
    if (kind === 'invariant') {
      // Fixture-supplied visit bounds model the result of a future control-flow analysis.
      if (header === 2 || !Number.isInteger(maxVisits) || maxVisits < 0 ||
          headerVisits + maxVisits > 32) return limit(site);
      headerVisits += maxVisits;
      scope.locals = normalizeFixtureBindings(scope.locals);
      scope.bindings = { ...entryBindings, ...scope.locals };
    }
    const { bindings, locals } = scope;
    scope.checked = [];
    for (const [predicate, expression] of expressions.entries()) {
      if (predicate === 4) return limit({ ...site, predicate });
      const checked = checkFixture({ kind, expression, bindings });
      for (const { name, location } of checked.references) {
        const captured = locals && Object.hasOwn(locals, name) ? capturedLocals : entryCaptures;
        if (Object.hasOwn(bindings, name)) {
          scope.captures.add(name);
          if (name !== 'result') {
            captured.add(name);
            if (captured.size > 8) return limit({ ...site, predicate, location });
          }
        }
      }
      if (checked.diagnostic) {
        const observed = { ...checked.diagnostic, ...site, predicate };
        if (observed.code === 'ZRYNA-K1004') return { diagnostic: observed };
        firstDiagnostic ??= observed;
      }
      scope.checked.push(checked);
    }
    scopes.push(scope);
  }
  if (firstDiagnostic) return { diagnostic: firstDiagnostic };

  function evaluate(scope, read) {
    let visits = 0;
    for (const [predicate, checked] of scope.checked.entries()) {
      const outcome = checked.evaluateCaptured(read);
      visits += outcome.visits;
      if (!outcome.pass) return { ...outcome, visits, predicate };
    }
    return { pass: true, visits };
  }

  const [entry, returned, ...headers] = scopes;
  return {
    evaluateCheckpoint(kind, input, header) {
      const scope = scopes.find((site) => site.kind === kind && site.header === header);
      if (!scope) throw new TypeError('Unknown fixture checkpoint');
      const snapshot = snapshotInput(scope.bindings, input, scope.captures);
      return evaluate(scope, name => snapshot[name]);
    },
    start(input) {
      const saved = Object.freeze(snapshotInput(entryBindings, input, entryCaptures));
      let scalarCopies = Object.keys(saved).length;
      const readEntry = name => saved[name];
      const admitted = evaluate(entry, readEntry);
      let active = admitted.pass;
      const visits = headers.map(() => 0);
      function requireActive() {
        if (!active) throw new Error('Fixture activation is closed');
      }
      return {
        entry: admitted,
        get scalarCopies() { return scalarCopies; },
        header(index, locals) {
          requireActive();
          active = false;
          const scope = Number.isInteger(index) && headers[index];
          if (!scope || ++visits[index] > scope.maxVisits) {
            throw new RangeError('Fixture header visit is outside its declared bound');
          }
          const snapshot = snapshotInput(scope.locals, locals, scope.localCaptures);
          scalarCopies += Object.keys(snapshot).length;
          const outcome = evaluate(scope, name => Object.hasOwn(snapshot, name) ? snapshot[name] : readEntry(name));
          active = outcome.pass;
          return outcome;
        },
        finish(result) {
          requireActive();
          active = false;
          const snapshot = snapshotInput({ result: resultType }, { result }, resultCapture);
          scalarCopies += Object.keys(snapshot).length;
          return evaluate(returned, name => name === 'result' ? snapshot.result : readEntry(name));
        },
      };
    },
  };
}
