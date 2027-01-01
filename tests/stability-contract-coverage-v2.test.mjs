// Finite declared-coverage units; synthetic mutations never count as host/source proof.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { requiredGates } from '../scripts/m6/registry.mjs';
import { requiredSourceGates, sourceRegistry } from '../scripts/m6/source-registry.mjs';
import { parseMethodology } from '../scripts/stability-gates/cli-performance-methodology-v4.mjs';
import { canonical, sha256 } from '../scripts/stability-gates/input.mjs';
import { checkDeclaredMaterials, validateDeclaredCoverage, parseDeclaredCoverage } from '../scripts/stability-gates/contract-coverage.mjs';
import { bytes, pristine, rejects, root, row } from './stability-contract-coverage-support.mjs';

test('complete-current-scope-index', () => {
  const document = pristine();
  const result = validateDeclaredCoverage(document);
  assert.equal(result.rows, 25); assert.equal(result.materials, 186);
  assert.equal(result.closureStatus, 'blocked'); assert.equal(result.proofQualified, false);
  assert(document.rows.every(item => item.evidence_state === 'not-collected-by-this-plan'));
  const material = checkDeclaredMaterials(document, bytes);
  assert.equal(material.files, 186); assert(material.bytes > 0);
  assert.equal(material.sourceAuthenticated, false);
  assert.equal(material.proofQualified, false);
  assert.equal(parseDeclaredCoverage(Buffer.from(canonical(document))).rows.length, 25);
  const raw = readFileSync(`${root}/tests/stability-contract-coverage-v2.json`);
  assert.throws(() => parseDeclaredCoverage(Buffer.concat([raw, Buffer.from(' ')])));
  assert.throws(() => parseDeclaredCoverage(Buffer.from('{"format":"first","format":"second"}\n')));
});
test('the M1 proof owners name the existing CLI suite and focused command', () => {
  const declared = row(pristine(), 'm1-default-language-cli-manifest');
  const [suite, command] = declared.existing_proof_owners;
  assert.deepEqual(declared.existing_proof_owners.map(item => item.owner), ['apps/zryna/tests/cli.rs', 'package.json']);
  assert.match(command.obligation, /pnpm m1:check/u);
  const { scripts } = JSON.parse(readFileSync(`${root}/${command.owner}`, 'utf8'));
  assert.equal(scripts['m1:check'], 'cargo test --locked -p zryna --test cli m1_ -- --nocapture');
  const source = bytes(suite.owner).toString('utf8');
  for (const name of suite.exact_names) assert(source.includes(`fn ${name}(`), name);
  rejects(doc => {
    row(doc, declared.id).existing_proof_owners[1].owner = 'scripts/run-m1-conformance.mjs';
  });
});
test('legacy-v1-is-immutable', () => {
  const expected = 'f339c9edba6773d63a252908dbfa094875a5ecb7c66843dd8017142f547e787b';
  assert.equal(sha256(bytes('tests/stability-gates-v1.json')), expected);
  const legacy = JSON.parse(bytes('tests/stability-gates-v1.json'));
  assert.equal(legacy.scope, 'current-support-preparation');
  assert.equal(legacy.gates.find(gate => gate.lane === 'performance').thresholds, null);
  assert(bytes('scripts/stability-gates/evidence.mjs').includes(Buffer.from("receipt.closureStatus, 'blocked'")));
  rejects(doc => { doc.historyPreserved.sha256 = '0'.repeat(64); });
  rejects(doc => { doc.historyPreserved.closure_status = 'passed'; });
});
test('missing-advertisement-or-version', () => {
  rejects(doc => { doc.rows.splice(0, 1); });
  rejects(doc => { doc.rows[0].versions.pop(); });
  rejects(doc => { doc.rows[0].advertised_surface = ''; });
  rejects(doc => { doc.rows[0].migration_rule_to_freeze = ''; });
});
test('unknown-extra-and-duplicate-row', () => {
  rejects(doc => { doc.rows.push(structuredClone(doc.rows[0])); });
  rejects(doc => { doc.rows[1] = structuredClone(doc.rows[0]); });
  rejects(doc => { [doc.rows[0], doc.rows[1]] = [doc.rows[1], doc.rows[0]]; });
  rejects(doc => { doc.rows[0].unknown = true; });
  rejects(doc => { doc.materialPins[1] = structuredClone(doc.materialPins[0]); });
  rejects(doc => { doc.materialPins[0].path = '../escape'; });
  const cyclic = pristine(); cyclic.unknown = cyclic;
  assert.throws(() => validateDeclaredCoverage(cyclic));
});
test('the declared coverage and performance snapshots agree on their shared inputs', () => {
  const { materials } = parseMethodology(
    readFileSync(new URL('./cli-performance-methodology-v4.json', import.meta.url)),
  );
  const performance = new Map(materials.map(pin => [pin.path, pin]));
  const shared = pristine().materialPins.filter(pin => performance.has(pin.path));
  assert.equal(shared.length, 8);
  for (const pin of shared) {
    assert.deepEqual(pin, performance.get(pin.path), pin.path);
  }
});
test('changed-authority-or-fixture', () => {
  const document = pristine();
  for (const path of [
    'docs/BETA_DISTRIBUTION.md', 'docs/CLI.md', 'examples/universal/add.zry', 'docs/STABILITY_EVIDENCE_PREPARATION.md',
    'apps/zryna/tests/m3_public.rs', 'scripts/m6/registry.mjs',
    'apps/zryna-language-server/tests/process/diagnostic_coordinates.rs',
    'docs/ARCHITECTURE.md', 'apps/zryna-language-server/tests/process.rs',
  ]) {
    assert.throws(() => checkDeclaredMaterials(document, name => {
      const original = bytes(name);
      if (name !== path) return original;
      const changed = Buffer.from(original); changed[0] ^= 1; return changed;
    }));
  }
  rejects(doc => { doc.materialPins[0].sha256 = '0'.repeat(64); });
  rejects(doc => { doc.materialPins[0].bytes += 1; });
  rejects(doc => { doc.rows[0].fixture_or_proof_inputs.pop(); });
  assert.equal(checkDeclaredMaterials(pristine(), bytes).proofQualified, false);
});
test('provider-migration-is-scope-aware', () => {
  rejects(doc => { row(doc, 'native-provider-and-fallback').versions[0] = 'bootstrap default'; });
  rejects(doc => { row(doc, 'native-provider-and-fallback').advertised_surface = 'bootstrap is default'; });
  rejects(doc => { row(doc, 'distribution-install-release').versions[0] = 'native-distribution.v2'; });
  rejects(doc => { row(doc, 'native-provider-and-fallback').migration_rule_to_freeze = 'v1 install gains v2 without proof'; });
});
test('m7-does-not-widen-legacy', () => {
  rejects(doc => { doc.rows[0].versions = row(doc, 'm7-bounded-generics-candidate').versions; });
  rejects(doc => { row(doc, 'm7-bounded-generics-candidate').explicit_exclusions = ['none']; });
  rejects(doc => { row(doc, 'm7-bounded-generics-candidate').fixture_or_proof_inputs.pop(); });
  rejects(doc => { row(doc, 'm7-bounded-generics-candidate').advertised_surface = 'templates are scalar host exports'; });
});
test('restricted-api-is-not-cli', () => {
  for (const id of ['native-c-restricted-typed-api', 'native-compile-recipe-typed-api', 'package-build-cache-typed-api']) {
    rejects(doc => { row(doc, id).advertised_surface = 'public CLI selector'; });
    rejects(doc => { row(doc, id).platforms = ['Windows native execution']; });
    rejects(doc => { row(doc, id).explicit_exclusions = ['none']; });
  }
});

test('merged-prerequisite-reference-never-authenticates-candidate', () => {
  const document = pristine();
  assert.equal(document.sourceSnapshot.mergedRevision, '4a5b9d423051e78766899d1d5f46ef3f4e0f39d6');
  assert.equal(document.sourceSnapshot.mergedTree, 'f4908f76574c405b68be39a65ccb74ca36c3fefa');
  assert.equal(document.sourceSnapshot.candidateRevision, null);
  assert(row(document, 'm7-bounded-generics-candidate').planning_status.startsWith('#416 implementation merged;'));
  assert.equal(validateDeclaredCoverage(document).sourceAuthenticated, false);
  rejects(doc => { doc.sourceSnapshot.mergedTree = '0'.repeat(40); });
  rejects(doc => { doc.sourceSnapshot.role = 'authenticated-418-candidate'; });
  rejects(doc => { doc.sourceSnapshot.sourceAuthenticated = true; });
  rejects(doc => { doc.sourceSnapshot.refresh = 'merged-once-no-fresh-proof-needed'; });
});
test('extracted-editor-fixtures-retain-byte-bound-coverage', () => {
  const document = pristine();
  const selected = row(document, 'editor-extension').fixture_or_proof_inputs;
  for (const name of ['extension-fixture.cjs', 'extension-responses.test.cjs', 'host-cli.test.cjs']) {
    const path = `editors/vscode-zryna/test/${name}`;
    assert(selected.includes(path));
    assert(document.materialPins.some(pin => pin.path === path));
    assert.throws(() => checkDeclaredMaterials(document, item => {
      const actual = bytes(item);
      if (item !== path) return actual;
      const mutated = Buffer.from(actual); mutated[0] ^= 1; return mutated;
    }));
    rejects(doc => { row(doc, 'editor-extension').fixture_or_proof_inputs = selected.filter(item => item !== path); });
  }
  assert.equal(checkDeclaredMaterials(pristine(), bytes).sourceAuthenticated, false);
});

test('M6 proof owners cover every reviewed-source project, tooling and setup gate', () => {
  const document = pristine();
  const obligations = [
    ['project-scaffolding-and-roots', 'project'],
    ['editor-extension', 'setup'],
  ];
  for (const [id, gate] of obligations) {
    const declared = row(document, id);
    const owner = declared.existing_proof_owners.find(item => item.gate_ids?.includes(gate));
    assert.deepEqual(owner?.gate_ids, [gate], id);
    assert.deepEqual(declared.platforms, ['Linux x86-64', 'Windows x64']);
    const hosts = sourceRegistry.gates.find(item => item.id === gate).platforms;
    assert.deepEqual(hosts, ['linux', 'windows'], gate);
    for (const path of ['scripts/m6/registry.mjs', 'scripts/m6/source-registry.mjs']) {
      assert(declared.fixture_or_proof_inputs.includes(path), path);
    }
    const index = declared.existing_proof_owners.indexOf(owner);
    rejects(doc => { row(doc, id).existing_proof_owners.splice(index, 1); });
    rejects(doc => { row(doc, id).existing_proof_owners[index].gate_ids = ['hosted']; });
  }
  const gates = new Set(document.rows.filter(item => !item.id.startsWith('m4-'))
    .flatMap(item => item.existing_proof_owners.flatMap(owner => owner.gate_ids ?? [])));
  assert.deepEqual(gates, new Set(sourceRegistry.gates.map(gate => gate.id)));
  assert.equal(requiredSourceGates.length, 23);
  assert.deepEqual(requiredSourceGates, requiredGates);
});

test('LSP coverage binds the Unicode diagnostic projection fixture to its process target', () => {
  const declared = row(pristine(), 'lsp-diagnostics-definition');
  const path = 'apps/zryna-language-server/tests/process/diagnostic_coordinates.rs';
  const name = 'stdio_diagnostics_preserve_bytes_and_project_negotiated_coordinates';
  assert(declared.fixture_or_proof_inputs.includes(path));
  assert(declared.existing_proof_owners[0].exact_names.includes(`diagnostic_coordinates::${name}`));
  assert(bytes(path).includes(Buffer.from(`fn ${name}(`)));
  assert(bytes('apps/zryna-language-server/tests/process.rs').includes(Buffer.from('mod diagnostic_coordinates;')));
  rejects(doc => {
    row(doc, declared.id).fixture_or_proof_inputs = declared.fixture_or_proof_inputs.filter(p => p !== path);
  });
  rejects(doc => { row(doc, declared.id).existing_proof_owners[0].exact_names.pop(); });
});
