import assert from 'node:assert/strict';
import { decodeTar } from '../distribution/archive-tar.mjs';
import { zipEntries } from '../m4/hosted-archive.mjs';
import { sha256 } from './input.mjs';
import { ORIGINALS, selection } from './lifecycle-private-io.mjs';

// Freeze all ten distributor selections, including the original preview, verifier and runtime.
const DOWNLOADS = 'ffc23084a6feefbf88e97e75006a0c71aeb93ab894057d409082d5d321d6a129';
const RAW = ['capture-main.tar.gz', 'capture-after.tar.gz'];
const OUTER = [...RAW, 'capture-complete.json', 'cc-command.json', 'cc-result.json',
  'cc-stdout.raw', 'cc-stderr.raw', 'upstream-license', 'download-selection.json',
  'binaries/compiler', 'binaries/test', 'binaries/supervisor', ...ORIGINALS.map(n => 'originals/' + n)];
const EXECUTION = ['artifact.zip', 'cosign', 'authentication.json', 'driver-result.json',
  'driver-stderr.raw', 'driver-stdout.raw', 'engine-discovery.json', 'handoff.json', 'manifest.json',
  'native.json', 'pair.json', 'platform-api.json', 'preparation.json',
  ...[0, 1, 2, 3].map(n => 'platform-api-' + n + '.raw')];
const RETENTION = 'home/runner/work/_temp/lifecycle-retention.txt';

export function recordedJson(bytes, limit = 256 * 1024) {
  assert(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= limit, 'bounded original JSON');
  const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(text);
  // The two producers differ in whitespace. Duplicate keys and alternate tokens fail replay.
  const compact = text.replace(/"(?:\\.|[^"\\])*"|\s+/gu, token => token.startsWith('"') ? token : '');
  assert(compact === JSON.stringify(value), 'ambiguous lifecycle JSON');
  return value;
}

function readZip({ artifact, zip }) {
  assert(Buffer.isBuffer(zip) && zip.length === artifact.size_in_bytes, 'original ZIP size');
  assert.equal('sha256:' + sha256(zip), artifact.digest, 'original ZIP digest');
  const files = new Map();
  zipEntries(zip, ({ path }, data) => files.set(path, data));
  return files;
}

export function verifyMember(bytes, pin) {
  assert(Buffer.isBuffer(bytes) && bytes.length === pin.bytes, 'retained member size');
  assert.equal(sha256(bytes), pin.sha256, 'retained member digest');
}

export async function captureMembers(capture) {
  const files = readZip(capture);
  assert.deepEqual([...files.keys()].sort(), [...OUTER].sort(), 'exact capture members');
  const downloads = files.get('download-selection.json');
  assert.equal(sha256(downloads), DOWNLOADS, 'reviewed original material selection');
  const { downloads: rows } = selection(downloads.toString('utf8'), 'capture');
  assert.equal(rows.length, ORIGINALS.length);
  for (const row of rows) verifyMember(files.get('originals/' + row.name), row);
  const complete = recordedJson(files.get('capture-complete.json'));
  assert.equal(complete.assetsSha256, DOWNLOADS);
  assert.deepEqual(complete.rawCapture, RAW.map(path => ({
    path, bytes: files.get(path).length, sha256: sha256(files.get(path)),
  })));
  const names = new Set();
  for (const path of RAW) {
    const records = await decodeTar(files.get(path), 'capture', 0);
    for (const row of records) {
      assert.equal(row.mode, 0o644);
      assert.equal(row.path.startsWith('licenses-after/'), path === RAW[1]);
      const name = row.path.toLowerCase();
      assert(!names.has(name) && names.size < 1024, 'unique bounded capture files');
      names.add(name);
      files.set('capture/' + row.path, row.data);
    }
  }
  return files;
}

export function executionMembers(execute, capture) {
  const files = executionInventory(readZip(execute), capture);
  for (const [name, bytes] of files) {
    if (name.startsWith('driver-') && name.endsWith('.raw')) continue;
    if (name === 'lifecycle-retention.txt') continue;
    recordedJson(bytes, name === 'pair.json' ? 16 * 1024 ** 2 : 4 * 1024 ** 2);
  }
  return files;
}

export function executionInventory(members, capture) {
  const pointer = members.get(RETENTION);
  assert(Buffer.isBuffer(pointer) && pointer.length === 43, 'one original retention record');
  const match = /^retention_root=\/(tmp\/zryna-lifecycle-[0-9A-Za-z]{6})\n$/u.exec(pointer.toString());
  assert(match, 'fixed observation directory');
  const prefix = match[1] + '/observations/';
  assert.deepEqual([...members.keys()].sort(), [RETENTION, ...EXECUTION.map(n => prefix + n)].sort(),
    'complete original execution archive');
  const get = name => members.get(prefix + name);
  assert(get('artifact.zip').equals(capture.zip), 'execution must consume the exact capture ZIP');
  assert(get('cosign').equals(capture.files.get('originals/cosign')), 'original verifier bytes');
  const files = new Map([['lifecycle-retention.txt', pointer]]);
  for (const name of EXECUTION.slice(2)) files.set(name, get(name));
  return files;
}
