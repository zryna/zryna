import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// These tests need an inert regular executable even when system utilities are symlinks.
export function writeNonzeroHelper(root) {
  const path = join(root, 'nonzero-helper');
  writeFileSync(path, `#!${process.execPath}\nprocess.exitCode = 1;\n`, { flag: 'wx', mode: 0o700 });
  return path;
}
