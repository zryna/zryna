import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  opendirSync, readSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_FILES = 512;
const MAX_CHECKOUT_BYTES = 192 * 1024 * 1024;

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function portable(path) {
  return typeof path === 'string' && path.length <= 240
    && path.split('/').every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && !part.endsWith('.'));
}

export function checkedPath(path, directory = false) {
  if (!isAbsolute(path)) throw new Error('an absolute local path is required');
  // Resolve Windows directory aliases before comparing the two checkout roots.
  const actual = directory ? realpathSync.native(path) : realpathSync(path);
  const metadata = lstatSync(actual);
  if (!(directory ? metadata.isDirectory() : metadata.isFile())) throw new Error('invalid local path');
  return actual;
}

function git(root, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 15_000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function checkoutIdentity(root) {
  if (realpathSync.native(git(root, 'rev-parse', '--show-toplevel').trim()) !== root) {
    throw new Error('expected the root of a Git checkout');
  }
  if (git(root, 'status', '--porcelain=v1', '--untracked-files=all') !== '') {
    throw new Error('release comparison requires a clean checkout');
  }
  return {
    commit: git(root, 'rev-parse', '--verify', 'HEAD').trim(),
    tree: git(root, 'rev-parse', '--verify', 'HEAD^{tree}').trim(),
  };
}

function plain(root, relative) {
  const expected = resolve(root, relative);
  const actual = realpathSync(expected);
  if (actual !== expected || !actual.startsWith(root + sep)) {
    throw new Error('source path escapes or aliases the selected checkout');
  }
  return actual;
}

function sameFile(left, right) {
  return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function sourceFile(root, relative, remaining) {
  const absolute = plain(root, relative);
  const before = lstatSync(absolute, { bigint: true });
  if (!before.isFile() || before.size > BigInt(remaining)) throw new Error('source byte limit');
  const handle = openSync(absolute, 'r');
  try {
    if (!sameFile(before, fstatSync(handle, { bigint: true }))) throw new Error('source changed during capture');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(handle, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error('source changed during capture');
      offset += count;
    }
    if (!sameFile(before, fstatSync(handle, { bigint: true }))
      || !sameFile(before, lstatSync(absolute, { bigint: true }))) {
      throw new Error('source changed during capture');
    }
    return bytes;
  } finally {
    closeSync(handle);
  }
}

export function capture(root, scope) {
  const files = new Map();
  let visited = 0;
  let remaining = MAX_SOURCE_BYTES;
  function scan(relative) {
    const dir = opendirSync(plain(root, relative));
    const entries = [];
    try {
      let item;
      while ((item = dir.readSync()) !== null) {
        if (++visited > MAX_SOURCE_FILES) throw new Error('source scope inventory limit');
        entries.push(item);
      }
    } finally {
      dir.closeSync();
    }
    entries.sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
    for (const item of entries) {
      const path = relative + '/' + item.name;
      if (!portable(path) || path.split('/').length > 16) {
        throw new Error('source scope inventory limit');
      }
      if (item.isDirectory()) {
        scan(path);
      } else if (!item.isFile()) {
        throw new Error('source scope contains a link or special path');
      } else if (item.name.endsWith('.zry')) {
        const bytes = sourceFile(root, path, remaining);
        remaining -= bytes.length;
        files.set(path, bytes);
      }
    }
  }
  try {
    scan(scope);
  } catch (error) {
    if (error.code !== 'ENOENT' || existsSync(resolve(root, scope))) throw error;
    files.clear();
  }
  return { files, id: sha(JSON.stringify([...files].map(([path, bytes]) => [path, sha(bytes)]))) };
}

export function checkScope(result, scope, snapshot) {
  if (result.graph && (!Array.isArray(result.graph.modules) || result.graph.modules.length === 0
    || !result.graph.modules.every(path => typeof path === 'string'
      && path.startsWith(scope + '/') && snapshot.files.has(path)))) {
    throw new Error('complete source closure must remain inside the selected scope');
  }
}

export function removeOwned(parent, path) {
  if (!existsSync(path)) return;
  if (dirname(path) !== parent || realpathSync(parent) !== parent
    || realpathSync(path) !== path || !lstatSync(path).isDirectory()) {
    throw new Error('cleanup refused for a changed path');
  }
  rmSync(path, { recursive: true });
}

export function privateCheckout(root, scope) {
  const parent = checkedPath(tmpdir(), true);
  const path = mkdtempSync(join(parent, 'zryna-loop-'));
  try {
    const tracked = git(root, 'ls-files', '--cached', '-z').split('\0').filter(Boolean);
    if (tracked.length > 8192 || new Set(tracked).size !== tracked.length) {
      throw new Error('checkout inventory limit or unresolved merge');
    }
    let size = 0;
    const createdDirectories = new Set([path]);
    for (const file of tracked) {
      if (!portable(file)) throw new Error('checkout contains an unsupported path');
      if (file.startsWith(scope + '/') && file.endsWith('.zry')) continue;
      const from = plain(root, file);
      const metadata = lstatSync(from);
      if (!metadata.isFile() || (size += metadata.size) > MAX_CHECKOUT_BYTES) {
        throw new Error('checkout copy limit');
      }
      const to = join(path, file);
      const directory = dirname(to);
      if (!createdDirectories.has(directory)) {
        mkdirSync(directory, { recursive: true });
        createdDirectories.add(directory);
      }
      copyFileSync(from, to);
    }
  } catch (error) {
    removeOwned(parent, path);
    throw error;
  }
  let previous = [];
  return {
    root: path,
    prepare(snapshot) {
      for (const file of previous) rmSync(join(path, file));
      previous = [];
      for (const [file, bytes] of snapshot.files) {
        const to = join(path, file);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, bytes, { flag: 'wx' });
        previous.push(file);
      }
    },
    close() { removeOwned(parent, path); },
  };
}
