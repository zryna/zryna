import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { sha256 } from '../scripts/stability-gates/input.mjs';
import { CENSUS_LIMITS } from '../scripts/stability-gates/source-census-v2.mjs';
import {
  captureMembers, executionInventory, executionMembers, recordedJson,
} from '../scripts/stability-gates/lifecycle-owner-archives.mjs';
import { replayCensus } from '../scripts/stability-gates/lifecycle-owner-replay.mjs';
import {
  lifecycleRequest, reviewedLifecycleRow, verifyLifecycleOwner,
} from '../scripts/stability-gates/lifecycle-owner-verify.mjs';
import { index, readMaterial } from './stability-required-owner-support.mjs';

const name = 'authenticated_large_provider_stages_then_compiles_and_removes_owned_stage';
const args = ['--root', resolve('.'), '--commit', 'a'.repeat(40), '--tree', 'b'.repeat(40),
  '--capture', '10', '--execute', '11'];

test('Linux selection overlays only the unresolved lifecycle declaration without changing v2', () => {
  const row = reviewedLifecycleRow(readMaterial);
  assert.deepEqual(row, { host: 'linux-x86_64', owner: 'installed-lifecycle',
    id: 'zryna-playground-compiler/lifecycle/' + name, fullTestName: name });
  assert.deepEqual(index.rows.find(r => r.id === row.id).primaryOwnerByHost, { 'linux-x86_64': null });
  assert.equal(index.owners[row.owner], undefined);
  assert(!Object.hasOwn(row, 'coverageCardinality'));
});

test('changed declarations, lifecycle producer or installed test cannot select the row', () => {
  for (const path of ['tests/stability-required-ignored-v2.json', '.github/workflows/native-host-facts.yml',
    'apps/zryna-playground-compiler/tests/lifecycle.rs', 'scripts/stability-gates/lifecycle-private-execute.mjs',
    'examples/playground/restricted/daemon/lifecycle-owner/lifecycle-supervisor.c']) {
    assert.throws(() => reviewedLifecycleRow(key => key === path ? Buffer.from('changed') : readMaterial(key)));
  }
});

test('explicit source and two distinct run IDs are mandatory before network access', async () => {
  const request = lifecycleRequest(args);
  assert.deepEqual([request.host, request.capture, request.execute], ['linux-x86_64', 10, 11]);
  for (const [i, token] of [[0, '--logs'], [1, '../checkout'], [3, 'HEAD'], [5, '0'], [7, '01'],
    [7, '0'], [9, '10'], [9, '9007199254740992'], [9, '1e4']]) {
    assert.throws(() => lifecycleRequest(args.with(i, token)));
  }
  assert.throws(() => lifecycleRequest([...args, '--skip']));
  for (const extra of [{ host: 'windows-x86_64' }, { host: 'linux-aarch64' },
    { proofQualified: true }, { capture: 11 }, { readLog() {} }, { ownerSelected: true }]) {
    await assert.rejects(verifyLifecycleOwner({ ...request, ...extra }));
  }
});

test('a summary, reduced receipt or altered archive cannot replace either original ZIP', async () => {
  const zip = Buffer.from('{"ownerSelected":true}');
  const artifact = { size_in_bytes: zip.length, digest: 'sha256:' + sha256(zip) };
  for (const data of [zip.subarray(1), Buffer.alloc(zip.length), zip]) {
    await assert.rejects(captureMembers({ artifact, zip: data }));
    assert.throws(() => executionMembers({ artifact, zip: data }, {}));
  }
});

test('retained JSON rejects malformed UTF-8, duplicate keys, trailing data and oversized input', () => {
  const text = '{"phase": "test", "detail": "a b"}\n';
  assert.deepEqual(recordedJson(Buffer.from(text)), { phase: 'test', detail: 'a b' });
  for (const raw of [Buffer.from([255]), Buffer.from('{"phase":0,"phase":1}'), Buffer.from(text + '{}'),
    Buffer.from('{"nested":{"a":1,"\\u0061":2}}')]) assert.throws(() => recordedJson(raw));
  assert.throws(() => recordedJson(Buffer.from(text), text.length - 1));
});

const pointer = 'home/runner/work/_temp/lifecycle-retention.txt';
const root = 'tmp/zryna-lifecycle-c0ffee';
const prefix = root + '/observations/';
function retained() {
  const zip = Buffer.from('capture'), verifier = Buffer.from('verifier');
  const capture = { zip, files: new Map([['originals/cosign', verifier]]) };
  const files = new Map([[pointer, Buffer.from('retention_root=/' + root + '\n')]]);
  for (const key of ['authentication', 'driver-result', 'engine-discovery', 'handoff', 'manifest',
    'native', 'pair', 'platform-api', 'preparation']) files.set(prefix + key + '.json', Buffer.from('{}'));
  for (const name of ['driver-stderr', 'driver-stdout', 'platform-api-0', 'platform-api-1',
    'platform-api-2', 'platform-api-3']) files.set(prefix + name + '.raw', Buffer.alloc(0));
  files.set(prefix + 'cosign', Buffer.from(verifier));
  files.set(prefix + 'artifact.zip', Buffer.from(zip));
  return { files, capture };
}

test('execution retains exactly one original capture and verifier under its own retention root', () => {
  const { files, capture } = retained();
  const records = executionInventory(files, capture);
  assert.equal(records.size, 16);
  assert.equal(records.get('pair.json'), files.get(prefix + 'pair.json'));
  for (const mutate of [
    f => f.delete(prefix + 'driver-stderr.raw'), f => f.delete(prefix + 'pair.json'),
    f => f.set(prefix + 'cosign', Buffer.from('changed')),
    f => f.set(prefix + 'artifact.zip', Buffer.from('another')),
    f => f.set(pointer, Buffer.from('retention_root=/tmp/zryna-lifecycle-000000\n')),
    f => f.set(prefix + 'extra', Buffer.alloc(0)),
  ]) {
    const changed = new Map(files);
    mutate(changed);
    assert.throws(() => executionInventory(changed, capture));
  }
});

test('a replacement census cannot authenticate itself by rewriting its own hashes', () => {
  const data = Buffer.from('first\n');
  const source = { repository: 'https://github.com/zryna/zryna', commit: 'a'.repeat(40),
    tree: 'b'.repeat(40), files: 1, bytes: 3, inventorySha256: sha256(data) };
  function inventory(raw, identity = source) {
    const shard = { path: 'inventory-0000.txt', bytes: raw.length, sha256: sha256(raw), records: 1 };
    const summary = { protocol: 's418-private-source-census-v2', ...identity, limits: CENSUS_LIMITS,
      shards: [shard] };
    const manifest = Buffer.from(JSON.stringify(summary) + '\n');
    return new Map([['source-before.json', Buffer.from(JSON.stringify({ ...summary,
      manifestSha256: sha256(manifest) }))], ['source-before/manifest.json', manifest],
    ['source-before/inventory-0000.txt', raw]]);
  }
  const replay = files => replayCensus(key => files.get(key), 'before', source);
  replay(inventory(data));
  assert.throws(() => replay(inventory(Buffer.from('other\n'))));
  assert.throws(() => replay(inventory(data, { ...source, tree: source.commit })));
  const partial = inventory(data);
  partial.delete('source-before/inventory-0000.txt');
  assert.throws(() => replay(partial));
});
