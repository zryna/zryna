import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  extractVerifiedProductionFiles,
} from '../scripts/distribution-release/extract-verified-files.mjs';
import {
  admitReleaseTransition, cleanInstalledEnvironment, removeVerifiedProductionFiles,
} from '../scripts/distribution-release/installed-lifecycle.mjs';

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map((name) => {
    const path = join(root, name);
    return [name, lstatSync(path).isDirectory() ? null : readFileSync(path)];
  });
}

function assertInstalled(root, files) {
  for (const { path, data } of files) assert.deepEqual(readFileSync(join(root, path)), data, path);
}

export function checkIncompleteUpgrade(fixture, previousVersion, previousFiles) {
  const { root, descriptor, files, distribution } = fixture;
  const existing = join(root, 'existing');
  mkdirSync(existing);
  const previous = extractVerifiedProductionFiles(join(existing, 'previous'), previousFiles);
  const cli = files.find(({ path }) => path.startsWith('bin/')).path;
  const searchPath = (dir) => cleanInstalledEnvironment(join(dir, cli), root).PATH.split(delimiter);
  const originalPath = searchPath(previous);
  assert.equal(originalPath[0], join(previous, 'bin'));
  assertInstalled(previous, previousFiles);
  writeFileSync(join(previous, 'bin', 'notes.txt'), 'keep previous notes\n');
  const project = join(existing, 'project');
  mkdirSync(join(project, 'src'), { recursive: true });
  writeFileSync(join(project, 'src', 'main.zry'), 'export function main(): i32 { return 42; }\n');
  writeFileSync(join(project, 'zryna.lock.json'), '{}\n');
  writeFileSync(join(project, 'output.bin'), Buffer.from([0, 1, 255]));
  const originalProject = snapshot(project);
  const originalInstallation = snapshot(previous);

  assert.equal(admitReleaseTransition(previousVersion, descriptor.version).operation, 'upgrade');
  const trial = extractVerifiedProductionFiles(join(existing, 'trial'), files);
  assertInstalled(trial, files);
  assert.equal(searchPath(trial)[0], join(trial, 'bin'));
  writeFileSync(join(trial, 'runtime', 'node', 'notes.txt'), 'keep trial notes\n');
  const runtime = distribution.files.find(({ role }) => role === 'runtime').path;
  // A removal that checks and deletes one file at a time would lose the earlier entries.
  assert.equal(files.at(-1).path, runtime);
  unlinkSync(join(trial, runtime));
  const retained = snapshot(existing);
  assert.throws(() => removeVerifiedProductionFiles(trial, files),
    /R423-INSTALLED-LIFECYCLE: owned installation file changed before removal/);
  assert.deepEqual(snapshot(existing), retained);
  assert.throws(() => extractVerifiedProductionFiles(trial, files), { code: 'EEXIST' });
  assert.throws(() => admitReleaseTransition(descriptor.version, previousVersion),
    /downgrade is forbidden/);
  const rollback = searchPath(previous);
  assert.deepEqual(rollback, originalPath);
  assert(!rollback.includes(join(trial, 'bin')));
  assert.deepEqual(snapshot(previous), originalInstallation);
  assert.deepEqual(snapshot(project), originalProject);
  assert.deepEqual(snapshot(existing), retained);

  const restored = extractVerifiedProductionFiles(join(root, 'restored'), files);
  assertInstalled(restored, files);
  assert.equal(searchPath(restored)[0], join(restored, 'bin'));
  const note = join(restored, 'bin', 'notes.txt');
  writeFileSync(note, 'keep restored notes\n');
  removeVerifiedProductionFiles(restored, files);
  for (const { path } of files) {
    assert.throws(() => lstatSync(join(restored, path)), { code: 'ENOENT' });
  }
  assert.throws(() => lstatSync(join(restored, 'runtime')), { code: 'ENOENT' });
  assert.equal(readFileSync(note, 'utf8'), 'keep restored notes\n');
  assert.deepEqual(snapshot(existing), retained);
}
