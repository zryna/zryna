import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, open, opendirSync, readSync, realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { maxCheckoutBytes, maxCheckoutFiles } from './model.mjs';

const invalid = () => { throw new Error('checkout material changed'); };
const openFile = promisify(open);
const block = Buffer.allocUnsafe(64 * 1024);

function requests() {
  const chunks = [];
  let size = 0;
  for (;;) {
    const length = readSync(0, block, 0, block.length, null);
    if (!length) break;
    if ((size += length) > 1024 * 1024) invalid();
    chunks.push(Buffer.from(block.subarray(0, length)));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function same(before, after) {
  return before.ino === after.ino && before.dev === after.dev && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && before.mode === after.mode;
}

async function verifyFile(path, before, row) {
  const [size, mode, expected] = row;
  if (!before.isFile() || before.size !== BigInt(size)) invalid();
  if (process.platform !== 'win32' && Boolean(before.mode & 0o100n) !== (mode === '100755')) invalid();
  const fd = await openFile(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  // Keep descriptor checks and hashing synchronous so each reader owns the shared buffer.
  try {
    if (!same(before, fstatSync(fd, { bigint: true }))) invalid();
    // Git's object identity includes the typed byte length and a NUL separator.
    const state = createHash('sha1').update('blob ' + size + '\0');
    for (let pos = 0; pos < size;) {
      const count = readSync(fd, block, 0, Math.min(block.length, size - pos), pos);
      if (!count) invalid();
      state.update(block.subarray(0, count));
      pos += count;
    }
    if (state.digest('hex') !== expected || !same(before, fstatSync(fd, { bigint: true }))) invalid();
  } finally {
    closeSync(fd);
  }
  if (!same(before, lstatSync(path, { bigint: true }))) invalid();
}

async function verifyBatch(batch) {
  const results = await Promise.allSettled(batch.map(args => verifyFile(...args)));
  batch.length = 0;
  if (results.some(item => item.status === 'rejected')) invalid();
}

async function verify(rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > maxCheckoutFiles) invalid();
  const files = new Map();
  const folders = new Set(['']);
  let bytes = 0;
  for (const [name, size, mode, hash] of rows) {
    if (!/^[A-Za-z0-9_./@+-]+$/.test(name) || files.has(name)
      || !Number.isSafeInteger(size) || size < 0 || (bytes += size) > maxCheckoutBytes
      || !/^100(?:644|755)$/.test(mode) || !/^[0-9a-f]{40}$/.test(hash)) invalid();
    const parts = name.split('/');
    if (parts.length > 32 || parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) invalid();
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
    files.set(name, [size, mode, hash]);
  }
  const root = realpathSync(process.argv[2]);
  if (root !== process.argv[2]) invalid();
  const pending = [''];
  let repository = false;
  while (pending.length) {
    const folder = pending.pop();
    const path = join(root, folder);
    const before = lstatSync(path, { bigint: true });
    if (!before.isDirectory() || realpathSync.native(path) !== path || !folders.delete(folder)) invalid();
    const directory = opendirSync(path);
    const batch = [];
    try {
      for (let item; (item = directory.readSync());) {
        const name = folder ? folder + '/' + item.name : item.name;
        const absolute = join(path, item.name);
        const stat = lstatSync(absolute, { bigint: true });
        if (stat.isSymbolicLink()) invalid();
        if (name === '.git' && stat.isDirectory()) repository = true;
        else if (stat.isDirectory() && folders.has(name)) pending.push(name);
        else if (files.has(name)) {
          batch.push([absolute, stat, files.get(name)]);
          files.delete(name);
          if (batch.length === 4) await verifyBatch(batch);
        } else invalid();
      }
      if (batch.length) await verifyBatch(batch);
    } finally {
      directory.closeSync();
    }
    if (!same(before, lstatSync(path, { bigint: true }))) invalid();
  }
  if (!repository || files.size || folders.size) invalid();
  return { files: rows.length, bytes };
}

try {
  process.stdout.write(JSON.stringify(await verify(requests())));
} catch {
  process.exitCode = 1;
}
