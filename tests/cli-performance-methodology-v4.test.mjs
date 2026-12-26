// Static/synthetic only: no command, tool, compiler, guest or benchmark execution.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canonical, readSafe, sha256 } from '../scripts/stability-gates/input.mjs';
import { checkKnownGraphs, checkSelectedBytes, matrixFor, parseMethodology,
  validateMethodology } from '../scripts/stability-gates/cli-performance-methodology-v4.mjs';
const raw = readFileSync(new URL('./cli-performance-methodology-v4.json', import.meta.url));
const fresh = () => parseMethodology(raw);
const matrixHashes = {
  'linux-x86_64': '1aa5376a752473e8840df428178d2662cfdd63dfe77247f59e0d24c3572adb55',
  'windows-x86_64': 'cbb18c05c7860bdfc8b6b461a37c850c157c28c6edbc85a799f4813cab7faa06',
};
test('current whole-document snapshot is fixed without any historical projection reader', () => {
  const document = fresh();
  assert.equal(sha256(raw), '9dc1a1cdd0df326dd9e81123a7c1b2ae65739123cf0c7b80365991203a495a5f');
  assert.equal(canonical(document), raw.toString('utf8'));
  assert.equal(document.format, 'zryna.cli-performance-methodology.draft.v4');
  assert(document.sourceRole.includes('839c9ff5e0853b0e45e8dcab39fa2add18d1137d'));
  assert.deepEqual(document.materials.filter(row => ['Cargo.toml', 'Cargo.lock'].includes(row.path)),
    [
      { bytes: 3389, path: 'Cargo.toml',
        sha256: '5dbdf3f8cbfffbe20f5a133c2ab0160751b5648fa6862ff13f03e3f964600234' },
      { bytes: 52112, path: 'Cargo.lock',
        sha256: '6e11f4f5ef56481f706393d9ce76eafd1b9406e90c5eadb67a770386d9aca599' },
    ]);
});
test('fixed exact argv outputs and all 24 Linux / 20 Windows cells preserve the original matrix', () => {
  for (const host of ['linux-x86_64', 'windows-x86_64']) {
    const rows = matrixFor(fresh(), host);
    assert.equal(rows.length, host === 'linux-x86_64' ? 24 : 20);
    assert.equal(sha256(canonical(JSON.parse(JSON.stringify(rows)))), matrixHashes[host]);
    assert.equal(rows.filter(row => row.phase === 'run' && row.target === 'native').length,
      host === 'linux-x86_64' ? 4 : 0);
  }
  assert.throws(() => matrixFor(fresh(), 'macos-aarch64'));
});
test('actual current selected sources oracles and all four known module graphs match fixed bytes', () => {
  const reader = (path, limit) => readSafe(process.env.ZRYNA_PERFORMANCE_UNIT_SOURCE_ROOT, path, limit);
  assert.equal(checkSelectedBytes(fresh(), reader).files, 27);
  assert.deepEqual(checkKnownGraphs(fresh(), reader).map(row => row.modules), [1, 2, 2, 1]);
});
test('missing changed or truncated selected bytes fail instead of learning current expected hashes', () => {
  for (const reader of [() => Buffer.alloc(0), () => Buffer.from('changed'), () => { throw Error('missing'); }]) {
    assert.throws(() => checkSelectedBytes(fresh(), reader));
  }
});
test('one warmup and five samples original source values and run compile semantics stay frozen', () => {
  const d = fresh(); assert.equal(d.samples.warmupsPerCell, 1); assert.equal(d.samples.measuredPerCell, 5);
  assert.equal(d.phases.run, 'run-cli-compile-plus-execution');
  assert.deepEqual(d.families.map(row => row.expectedValue.value), [-2147483648, 42, 29, 97]);
  assert.deepEqual(d.families.map(row => row.profile), [null, 'control-flow-v1', 'data-ownership-v1', 'bounded-generics-v1']);
});
test('caller rewrites of pins commands graph profiles values samples caps or authority are rejected', () => {
  for (const mutate of [d => { d.materials[3].sha256 = '0'.repeat(64); },
    d => { d.sourceRole = 'caller authenticated'; }, d => { d.families[2].moduleGraph[0].imports = []; },
    d => { d.families[0].entry = 'other.zry'; }, d => { d.families[3].expectedValue.value = 1; },
    d => { d.families[3].profile = null; }, d => { d.samples.measuredPerCell = 1; },
    d => { d.collection.hostWallGuardMs = 999999; }, d => { d.thresholds = { wall: 1 }; },
    d => { d.baselineAuthority = {}; }, d => { d.closureStatus = 'closed'; }]) {
    const document = fresh(); mutate(document); assert.throws(() => validateMethodology(document));
  }
  assert.throws(() => parseMethodology(Buffer.from('{"a":1,"a":2}\n')));
  assert.throws(() => parseMethodology(Buffer.from(JSON.stringify(JSON.parse(raw), null, 2))));
});
test('current declaration and collected status never issue source baseline threshold or closure authority', () => {
  const status = validateMethodology(fresh());
  assert.equal(status.sourceAuthenticated, false); assert.equal(status.performanceQualified, false);
  assert.equal(status.baselineAuthority, null); assert.equal(status.thresholds, null);
  assert.equal(status.collectorImplemented, false); assert.equal(status.hostCells, 44); assert(Object.isFrozen(status));
});
