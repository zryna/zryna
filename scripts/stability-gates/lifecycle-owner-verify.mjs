// One Linux observation. Neither a caller-provided summary nor the v2 log reader selects this owner.
import assert from 'node:assert/strict';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exact, parse, readSafe, sha256 } from './input.mjs';
import { snapshot, unchanged } from './source.mjs';
import { CATALOGUE_PATH, CATALOGUE_SHA256 } from './required-owner-authority.mjs';
import { checkRequiredMaterials, parseRequiredDeclarations } from './required-owner-logs.mjs';
import { acquireLifecycleRuns } from './lifecycle-owner-hosted.mjs';
import { validateLifecycleSelection } from './lifecycle-owner-platform.mjs';
import { captureMembers, executionMembers, recordedJson, verifyMember } from './lifecycle-owner-archives.mjs';
import { replayPrebuild } from './lifecycle-owner-replay.mjs';
import { verifyLifecycleHandoff } from './lifecycle-owner-handoff.mjs';
import { verifyLifecyclePhases } from './lifecycle-owner-phases.mjs';

const reader = fileURLToPath(new URL('../../', import.meta.url));
const SELECTION = '6ad376d74f5b6f195ea27ab73f2e4e57e935b6c0d10d59ca3d6e341ce42f0ae8';
const HOST = 'linux-x86_64';

export function reviewedLifecycleRow(material) {
  const bytes = readSafe(reader, 'tests/lifecycle-owner-selection-v1.json');
  assert.equal(sha256(bytes), SELECTION, 'reviewed lifecycle selection');
  const selected = parse(bytes);
  assert.equal(selected.format, 'zryna.linux-lifecycle-selection.v1');
  assert.equal(selected.catalogueSha256, CATALOGUE_SHA256);
  assert.equal(selected.host, HOST);
  assert.equal(selected.owner, 'installed-lifecycle');
  const inventory = parseRequiredDeclarations(material(CATALOGUE_PATH));
  checkRequiredMaterials(inventory, material);
  const row = inventory.rows.find(r => r.id === selected.row);
  assert(row && row.package === 'zryna-playground-compiler' && row.target === 'lifecycle');
  assert.deepEqual(row.hosts, [HOST]);
  assert.deepEqual(row.primaryOwnerByHost, { [HOST]: null });
  assert.deepEqual(row.alternatives, []);
  assert.equal(row.role, 'conditional-installed-lifecycle-not-automatically-excluded');
  for (const file of selected.producerInputs) verifyMember(material(file.path), file);
  return Object.freeze({ id: row.id, fullTestName: row.fullTestName, host: HOST, owner: selected.owner });
}

function evidence({ run, artifact, job, check }) {
  return { run: run.id, attempt: run.run_attempt, job: job.id, check: check.id,
    artifact: artifact.id, bytes: artifact.size_in_bytes, sha256: artifact.digest.slice(7),
    expiresAt: artifact.expires_at };
}

export async function verifyLifecycleOwner(input) {
  exact(input, ['root', 'host', 'commit', 'tree', 'capture', 'execute'], 'Linux lifecycle request');
  const { root, host, commit, tree, ...ids } = input;
  assert.equal(host, HOST, 'Linux x86-64 lifecycle only');
  assert(isAbsolute(root), 'absolute clean checkout path');
  const selected = { commit, tree, ...ids };
  validateLifecycleSelection(selected);
  const source = snapshot(root);
  assert.equal(source.commit, commit, 'exact tested main commit');
  assert.equal(source.tree, tree, 'exact tested tree');
  const material = (path, size) => readSafe(root, path, size ?? 2 * 1024 * 1024);
  const row = reviewedLifecycleRow(material);
  const { capture, execute } = await acquireLifecycleRuns(selected);
  capture.files = await captureMembers(capture);
  const files = executionMembers(execute, capture);
  const pair = recordedJson(files.get('pair.json'), 16 * 1024 ** 2);
  const handoff = recordedJson(files.get('handoff.json'));
  replayPrebuild(capture.files, source, material, handoff);
  const binding = verifyLifecycleHandoff({ capture, execute, files, pair, commit, tree });
  assert.equal(handoff.plan.row, row.id);
  const counts = verifyLifecyclePhases(pair, handoff.runtime.files);
  unchanged(source, snapshot(root));
  for (const { artifact } of [capture, execute]) {
    assert(Date.parse(artifact.expires_at) > Date.now(), 'original expired during replay');
  }
  return {
    format: 'zryna.linux-lifecycle-observation.v1', source, ...row, selectionSha256: SELECTION,
    capture: evidence(capture), execute: evidence(execute), planSha256: binding.planSha256,
    pairSha256: sha256(files.get('pair.json')), ...counts, coverageCardinality: 1,
    rawIgnoredSubtracted: 0, sourceAuthenticated: true, ownerSelected: true,
    proofQualified: false, performanceQualified: false, thresholds: null, closureStatus: 'blocked',
  };
}

export function lifecycleRequest(args) {
  assert.equal(args.length, 10, 'expected --root PATH --commit SHA --tree SHA --capture ID --execute ID');
  const values = { host: HOST };
  for (const [i, name] of ['root', 'commit', 'tree', 'capture', 'execute'].entries()) {
    assert.equal(args[2 * i], '--' + name);
    const value = args[2 * i + 1];
    if (i < 3) values[name] = value;
    else {
      assert.match(value, /^[1-9][0-9]{0,15}$/u, 'canonical run ID');
      values[name] = Number(value);
    }
  }
  assert(isAbsolute(values.root));
  validateLifecycleSelection(values);
  return values;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await verifyLifecycleOwner(lifecycleRequest(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write('Lifecycle verification failed: ' + error.message.split('\n')[0].slice(0, 200) + '\n');
    process.exitCode = 1;
  }
}
