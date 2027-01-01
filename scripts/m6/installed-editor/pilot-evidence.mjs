import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capture, readBytes } from './files.mjs';
import { sha } from './materials.mjs';
import pilot from './pilot.cjs';
import { waitJson } from './trust.mjs';

export async function verifyPilot(report, { setup, workspace, userData, output, deadline }) {
  const read = (path, limit = 65536) => readBytes(path, deadline, limit);
  const manifest = await read(join(setup.setup, 'setup.json'), 1024 * 1024);
  assert.equal(sha(manifest), setup.digest);
  const { files } = JSON.parse(manifest);
  const documents = [];
  for (const name of pilot.samples) {
    const original = sha(await read(join(setup.setup, 'examples', name)));
    assert.equal(original, files.find(item => item.path === 'examples/' + name).sha256);
    const saved = sha(await read(join(workspace, 'pilot', name)));
    assert.notEqual(saved, original);
    documents.push({ name, original, saved });
  }
  assert.deepEqual(report.documents, documents);
  assert.equal(report.diagnostic, 'ZRYNA-M1006');
  assert.equal(report.recovered, true);
  assert(Array.isArray(report.runs) && report.runs.length === pilot.cases.length);
  const projects = new Set(), runs = [];
  const destination = join(output, 'pilot-generated');
  await mkdir(destination);
  for (const [index, { selection, results }] of pilot.cases.entries()) {
    const { project } = report.runs[index];
    assert(typeof project === 'string' && /^run-[0-9a-f]{24}$/.test(project) && !projects.has(project));
    projects.add(project);
    const hash = documents[Math.floor(index / 2)].saved;
    assert.deepEqual(report.runs[index], { project, selection, results, hash });
    const root = join(userData, 'User', 'globalStorage', 'zryna.zryna', 'runs', project);
    assert.equal(sha(await read(join(root, 'src', 'main.zry'))), hash);
    const bundle = join(root, '.zryna', 'out', 'result.run');
    const version = selection.profile === 'i32-v1' ? 1 : 2;
    const record = JSON.parse(await read(join(bundle, 'zryna-manifest-v' + version + '.json')));
    assert.equal(record.version, version);
    assert.equal(record.command, 'run');
    assert.equal(record.profile, version === 1 ? 'zryna-m1-cli-v1' : 'zryna-control-flow-v1');
    assert.equal(record.entrypoint, 'src/main.zry');
    assert.equal(record.stem, 'result');
    if (version === 1) assert.equal(record.source_sha256, hash);
    else {
      assert.match(record.graph_sha256, /^[a-f0-9]{64}$/);
      assert.deepEqual(record.sources, [{ id: 0, path: 'src/main.zry', sha256: hash }]);
      assert.deepEqual(record.edges, []);
    }
    const { target, name, args } = selection;
    assert.deepEqual(record.targets, [target]);
    assert.deepEqual(record.invocation, { export: name, arguments: args.map(({ type, value }) => ({
      type, value: type === 'bool' ? value === 'true' : Number(value),
    })) });
    assert.deepEqual(record.results, results);
    const suffix = target === 'javascript' ? '.mjs' : '.wasm';
    assert(Array.isArray(record.artifacts) && record.artifacts.length === 1);
    const artifact = record.artifacts[0];
    assert.equal(artifact.target, target);
    assert.equal(artifact.path, target + '/result' + suffix);
    assert.equal(artifact.kind, target === 'javascript' ? 'ecmascript-module' : 'core-webassembly-module');
    assert(Number.isSafeInteger(artifact.bytes) && artifact.bytes > 0 && artifact.bytes <= 8388608);
    const file = index + suffix;
    const { bytes, sha256 } = artifact;
    await capture(join(bundle, target, 'result' + suffix), join(destination, file), { bytes, sha256 }, deadline);
    runs.push({ selection, results, hash, artifact: { file, bytes, sha256 } });
  }
  return { documents, diagnostic: report.diagnostic, recovered: true, runs };
}

export async function observePilot({ pilotPath, failed, source, ...options }) {
  const receipt = { format: 'zryna.installed-pilot-observation.v1', source,
    setupSha256: options.setup.digest, platform: process.platform, invocation: 'typed-command',
    independentParticipant: false, status: 'unavailable' };
  try {
    const report = await waitJson(pilotPath, options.deadline, failed);
    receipt.status = 'failed';
    if (!report.failed) {
      const verified = await verifyPilot(report, options);
      Object.assign(receipt, verified, { status: 'verified' });
    }
  } catch {
    // This observation cannot grant acceptance or change the original nine host checks.
  }
  try {
    await writeFile(join(options.output, 'PILOT.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  } catch { console.warn('Supplemental pilot receipt unavailable.'); }
}
