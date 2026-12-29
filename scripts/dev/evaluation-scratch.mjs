import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

const prefix = 'zryna-eval-';
const transient = new Set(['EBUSY', 'EACCES', 'EPERM', 'ENOTEMPTY']);
const retryDelaysMs = [100, 200, 300, 400, 500];

function directory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error('expected a direct evaluation scratch directory');
  }
  return stat;
}

function sameDirectory(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

export function createEvaluationScratch(parent) {
  const ownerParent = directory(parent);
  const path = mkdtempSync(join(parent, prefix));
  const owner = directory(path);

  async function cleanup({ platform = process.platform, remove = rmSync, wait = setTimeout } = {}) {
    const delays = platform === 'win32' ? retryDelaysMs : [];
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (dirname(path) !== parent || !/^zryna-eval-[A-Za-z0-9]{6}$/u.test(basename(path)) ||
          !sameDirectory(ownerParent, directory(parent)) || !sameDirectory(owner, directory(path))) {
        throw new Error('evaluation scratch identity changed');
      }
      try {
        remove(path, { recursive: true });
      } catch (error) {
        if (attempt >= delays.length || !transient.has(error?.code)) throw error;
        await wait(delays[attempt]);
        continue;
      }
      if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('evaluation scratch removal unconfirmed');
      return;
    }
  }

  return Object.freeze({ path, cleanup });
}
