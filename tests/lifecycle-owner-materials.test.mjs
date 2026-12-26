import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { graphFixture } from '../scripts/m6/compiler-release/material-fixtures.mjs';
import { selectLifecycleCrates, captureLifecycleCrates } from '../scripts/stability-gates/lifecycle-owner-materials.mjs';
import { securityNativeRecipe } from '../scripts/distribution/rust-security-materials.mjs';
import { sha256 } from '../scripts/distribution/canonical.mjs';

function fixture(name = 'wasmtime', version = '48.0.12') {
  const { metadata, sourceRoot } = graphFixture();
  metadata.packages[0].dependencies = [];
  Object.assign(metadata.packages[1], { name, version,
    manifest_path: `/synthetic-cache/${name}-${version}/Cargo.toml` });
  return { metadata, sourceRoot, cargoLock: readFileSync(new URL('../Cargo.lock', import.meta.url)),
    cargoTree: Buffer.from(`zryna-playground-compiler v0.1.0 (${sourceRoot}/apps/zryna-playground-compiler)\n${name} v${version}\n`) };
}
test('lifecycle selection uses the pinned current security record for patched compiler crates', () => {
  for (const [name, version] of [['wasmtime', '48.0.12'], ['cranelift-codegen', '0.135.12'], ['wasmparser', '0.254.2']]) {
    const result = selectLifecycleCrates(fixture(name, version));
    assert.equal(result.external.length, 1);
    assert.equal(result.external[0].pin.name, name); assert.equal(result.external[0].pin.version, version);
    result.external[0].pin.crateSha256 = '0'.repeat(64);
    assert.notEqual(selectLifecycleCrates(fixture(name, version)).external[0].pin.crateSha256, '0'.repeat(64));
  }
});
test('the Linux dependency record keeps canonical source and cache paths on either review host', () => {
  const value = fixture();
  const selected = selectLifecycleCrates(value);
  assert.equal(selected.external[0].cacheRoot, '/synthetic-cache/wasmtime-48.0.12');
  for (const root of ['C:/synthetic-source', '/synthetic-source/.', '//synthetic-source']) {
    const invalid = fixture();
    invalid.sourceRoot = invalid.metadata.workspace_root = root;
    assert.throws(() => selectLifecycleCrates(invalid), /metadata source root/);
  }
  const outside = fixture();
  outside.metadata.packages[0].manifest_path = '/other/apps/zryna-playground-compiler/Cargo.toml';
  assert.throws(() => selectLifecycleCrates(outside));
  const substituted = fixture();
  substituted.metadata.packages[1].manifest_path = 'C:/synthetic-cache/wasmtime-48.0.12/Cargo.toml';
  assert.throws(() => selectLifecycleCrates(substituted), /registry path/);
});
test('lifecycle rejects stale or substituted locks and unknown crate versions', () => {
  const value = fixture();
  assert.throws(() => selectLifecycleCrates({ ...value, cargoLock: Buffer.concat([value.cargoLock, Buffer.from('\n')]) }), /exact lock/);
  assert.throws(() => selectLifecycleCrates(fixture('wasmtime', '48.0.8')), /unknown crate|lock identity/);
  assert.throws(() => selectLifecycleCrates({ ...value, approved: new Map() }));
});
test('lifecycle cannot hide test-only dependencies in a normal/build graph', () => {
  const value = fixture(); value.metadata.packages[0].dependencies.push({ name: 'hidden-test-crate', kind: 'dev' });
  assert.throws(() => selectLifecycleCrates(value), /forbids root dev dependencies/);
});
test('lifecycle requires original captures and rejects caller supplied authority', () => {
  const value = { ...fixture(), crateArchives: [], upstreamLicense: null };
  assert.throws(() => captureLifecycleCrates(value), /capture count/);
  assert.throws(() => captureLifecycleCrates({ ...value, executionApproved: true }));
});
test('mutating a shared recipe export cannot substitute the lifecycle lock before or after module import', async () => {
  const value = fixture(), original = { ...securityNativeRecipe.cargoLock };
  const substituted = { ...value, cargoLock: Buffer.concat([value.cargoLock, Buffer.from('\n')]) };
  try {
    Object.assign(securityNativeRecipe.cargoLock, { bytes: substituted.cargoLock.length, sha256: sha256(substituted.cargoLock) });
    assert.throws(() => selectLifecycleCrates(substituted), /exact lock/);
    const fresh = await import('../scripts/stability-gates/lifecycle-owner-materials.mjs?recipe-mutation');
    assert.throws(() => fresh.selectLifecycleCrates(substituted), /exact lock/);
    assert.equal(fresh.selectLifecycleCrates(value).external.length, 1);
  } finally { Object.assign(securityNativeRecipe.cargoLock, original); }
});
