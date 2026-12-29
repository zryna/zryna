import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { commit, git } from '../structure/repository.mjs';
import { digest } from './workspace.mjs';

export const program = 'tests/development-evaluation-program';
export const sourcePath = file => program + '/' + file;

const fixtureDigest = 'ab2032dc18744dabedb4e5a0d0b7067cf7177ba8041fc4c80a21a8e5c13814cc';
export function loadSuite() {
  const file = new URL('../../tests/development-evaluation/v1/tasks.json', import.meta.url);
  const bytes = readFileSync(file);
  if (digest(bytes) !== fixtureDigest) throw new Error('evaluation fixture digest mismatch');
  return { ...JSON.parse(bytes), fixtureDigest };
}

export function proposalInput(task) {
  const { id, requirement, entry, caller, symbol, candidates, edit, create, output, followup, sources } = task;
  return { id, requirement, entry, caller, symbol, candidates, edit, create, output, followup,
    files: [...new Set([...Object.keys(sources), output])] };
}

function filePath(root, file) {
  if (!/^[a-z][a-z0-9-]*\.zry$/.test(file)) throw new Error('invalid evaluation fixture path');
  return join(root, program, file);
}

export function snapshot(root, files) {
  return Object.fromEntries(files.map(file => {
    try {
      return [file, readFileSync(filePath(root, file), 'utf8')];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return [file, null];
    }
  }));
}

export function inputRevision(files) {
  return digest(JSON.stringify(files));
}

function writeSnapshot(root, files) {
  for (const [file, content] of Object.entries(files)) {
    const path = filePath(root, file);
    if (content !== null) writeFileSync(path, content);
    else {
      try { unlinkSync(path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export function freshProject(repository, revision, root, files) {
  git(repository, ['-c', 'core.autocrlf=false', 'clone', '--quiet', '--template=', '--depth', '1',
    '--no-tags', pathToFileURL(repository).href, root]);
  if (commit(root, 'HEAD') !== revision) throw new Error('evaluation checkout revision changed');
  mkdirSync(join(root, program));
  writeSnapshot(root, files);
  git(root, ['add', '--', program]);
}

export function restore(root, files) {
  writeSnapshot(root, files);
}

export function concurrentChange(root, file) {
  const suffix = '// Concurrent checkout edit.\n';
  appendFileSync(filePath(root, file), suffix);
  return suffix;
}

export function applyProposal(root, task, proposal, recordApplied) {
  const files = snapshot(root, task.files);
  if (inputRevision(files) !== proposal.revision) return 'stale-proposal';
  if (!task.candidates.includes(proposal.file)) return 'unapproved-proposal';

  const edits = task.create
    ? [{ path: task.output, before: null, after: task.create.replace('MODULE_PATH', proposal.file) }]
    : [{ path: proposal.file, ...task.edit }, ...(task.followup ? [task.followup] : [])];
  const replacements = {};
  for (const { path, before, after } of edits) {
    const content = files[path];
    if (content === undefined || Object.hasOwn(replacements, path)) return 'unapproved-proposal';
    if (before === null) {
      if (content !== null) return 'edit-precondition';
      replacements[path] = after;
    } else {
      if (content === null || content.split(before).length !== 2) return 'edit-precondition';
      replacements[path] = content.replace(before, () => after);
    }
  }
  writeSnapshot(root, replacements);
  recordApplied?.({ ...files, ...replacements });
  return 'applied';
}
