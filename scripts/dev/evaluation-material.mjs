import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { opendirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readStableFile } from '../m4/registry-files.mjs';
import { maxCheckoutBytes, maxCheckoutFiles } from '../performance-proposal/model.mjs';
import { verifyMaterial } from '../performance-proposal/trial.mjs';
import { program, sourcePath } from './evaluation-project.mjs';

const treeLimit = 1024 * 1024;

function invalid() {
  throw new Error('unverified evaluation material');
}

export function readCheckoutInventory(repository, revision) {
  if (!/^[a-f0-9]{40}$/u.test(revision)) invalid();
  const result = spawnSync('git', ['ls-tree', '-r', '-l', '-z', '--full-tree', revision], {
    cwd: repository, timeout: 5000, maxBuffer: treeLimit, windowsHide: true, shell: false,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.signal) invalid();
  return parseCheckoutInventory(result.stdout);
}

export function parseCheckoutInventory(output) {
  if (!Buffer.isBuffer(output) || output.length > treeLimit) invalid();
  const records = new TextDecoder('utf-8', { fatal: true }).decode(output).split('\0');
  if (records.pop() !== '' || !records.length || records.length > maxCheckoutFiles) invalid();
  let bytes = 0;
  const paths = new Set();
  const rows = records.map(record => {
    const match = /^(100(?:644|755)) blob ([a-f0-9]{40}) +([0-9]+)\t([A-Za-z0-9_./@+-]+)$/u.exec(record);
    if (!match || match[0] !== record) invalid();
    const [, mode, hash, length, path] = match;
    const size = Number(length);
    const parts = path.toLowerCase().split('/');
    if (!Number.isSafeInteger(size) || (bytes += size) > maxCheckoutBytes ||
        parts.length > 32 || parts.some(part => !part || part === '.' || part === '..' || part === '.git') ||
        paths.has(path.toLowerCase())) invalid();
    paths.add(path.toLowerCase());
    return [path, size, mode, hash];
  });
  return { rows, bytes };
}

function expectedFixtures(files) {
  const entries = Object.entries(files);
  if (!entries.length || entries.length > 32) invalid();
  const expected = new Map();
  let bytes = 0;
  for (const [name, text] of entries) {
    if (!/^[a-z][a-z0-9-]*\.zry$/u.test(name)) invalid();
    if (text === null) continue;
    if (typeof text !== 'string' || !text.isWellFormed() || (bytes += Buffer.byteLength(text)) > treeLimit) invalid();
    expected.set(name, Buffer.from(text));
  }
  if (!expected.size) invalid();
  return { expected, bytes };
}

export async function verifyCheckout(root, inventory, files) {
  const fixtures = expectedFixtures(files);
  const rows = [...inventory.rows];
  for (const [name, content] of fixtures.expected) {
    const hash = createHash('sha1').update('blob ' + content.length + '\0').update(content).digest('hex');
    rows.push([sourcePath(name), content.length, '100644', hash]);
  }
  return verifyMaterial(root, { rows, bytes: inventory.bytes + fixtures.bytes }, cap => cap);
}

export function verifyFixtures(root, files) {
  const { expected, bytes } = expectedFixtures(files);
  const directory = join(root, program);
  if (realpathSync.native(directory) !== directory) invalid();
  const handle = opendirSync(directory);
  const count = expected.size;
  try {
    for (let item; (item = handle.readSync());) {
      const content = expected.get(item.name);
      if (!content ||
          !readStableFile(join(directory, item.name), content.length, 'evaluation fixture').equals(content)) invalid();
      expected.delete(item.name);
    }
    if (expected.size) invalid();
  } finally {
    handle.closeSync();
  }
  return { files: count, bytes };
}

export async function recordMaterial(records, phase, operation, attempt) {
  const start = performance.now();
  const identity = attempt === undefined ? { phase } : { phase, attempt };
  try {
    const observation = await operation();
    records.push({ ...identity, status: 'verified', elapsedMs: performance.now() - start, ...observation });
    return true;
  } catch (error) {
    records.push({ ...identity, status: 'unavailable', elapsedMs: performance.now() - start,
      ...(error?.cleanupUnconfirmed && { scratchRetained: true }),
      reason: error?.code === 'ETIMEDOUT' ? 'timeout' : 'unverified-material' });
    return false;
  }
}
