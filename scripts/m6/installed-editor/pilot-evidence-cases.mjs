import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { sha } from './materials.mjs';
import { observePilot } from './pilot-evidence.mjs';
import pilot from './pilot.cjs';

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'p11-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const setup = join(root, 's'), workspace = join(root, 'w'), output = join(root, 'o');
  const userData = join(root, 'p'), pilotPath = join(root, 'host.json');
  const source = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
  const files = [], documents = [], runs = [], artifacts = [], manifests = [];
  await mkdir(output);
  const put = async (path, content) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, { flag: 'wx' });
  };
  for (const name of pilot.samples) {
    const original = 'sample ' + name, saved = 'formatted ' + name;
    await put(join(setup, 'examples', name), original);
    await put(join(workspace, 'pilot', name), saved);
    files.push({ path: 'examples/' + name, sha256: sha(original), size: original.length });
    documents.push({ name, original: sha(original), saved: sha(saved) });
  }
  const setupJson = JSON.stringify({ files });
  await put(join(setup, 'setup.json'), setupJson);
  for (const [index, { selection, results }] of pilot.cases.entries()) {
    const project = 'run-' + String(index).padStart(24, '0');
    const dir = join(userData, 'User', 'globalStorage', 'zryna.zryna', 'runs', project);
    const version = index < 2 ? 1 : 2;
    const { name, saved } = documents[version - 1];
    await put(join(dir, 'src', 'main.zry'), 'formatted ' + name);
    runs.push(structuredClone({ project, selection, results, hash: saved }));
    const { target } = selection;
    const js = target === 'javascript';
    const path = target + '/result.' + (js ? 'mjs' : 'wasm');
    const bytes = Buffer.from('fixture ' + index);
    const bundle = join(dir, '.zryna', 'out', 'result.run');
    artifacts.push(join(bundle, path));
    await put(artifacts[index], bytes);
    const record = {
      version, command: 'run', profile: version === 1 ? 'zryna-m1-cli-v1' : 'zryna-control-flow-v1',
      entrypoint: 'src/main.zry', stem: 'result', results, targets: [target],
      invocation: { export: selection.name, arguments: selection.args.map(({ type, value }) => ({
        type, value: JSON.parse(value),
      })) },
      artifacts: [{ path, kind: js ? 'ecmascript-module' : 'core-webassembly-module',
        target, sha256: sha(bytes), bytes: bytes.length }],
    };
    if (version === 1) record.source_sha256 = saved;
    else Object.assign(record, { graph_sha256: 'a'.repeat(64), sources: [{ id: 0, path: 'src/main.zry', sha256: saved }], edges: [] });
    const file = join(bundle, 'zryna-manifest-v' + version + '.json');
    await put(file, JSON.stringify(record));
    manifests.push(file);
  }
  const report = { documents, runs, diagnostic: 'ZRYNA-M1006', recovered: true };
  return { report, output, artifacts, manifests, async observe(ready = true) {
    await put(pilotPath, JSON.stringify(report));
    if (ready) await put(pilotPath + '.ready', '');
    await observePilot({ pilotPath, source, userData, output, workspace,
      failed: () => new Error('host exited'), deadline: performance.now() + 10000,
      setup: { setup, digest: sha(setupJson) } });
    return JSON.parse(await readFile(join(output, 'PILOT.json')));
  } };
}

test('supplement retains four independent outputs without claiming external participation', async t => {
  const f = await fixture(t);
  const result = await f.observe();
  assert.equal(result.status, 'verified');
  assert.equal(result.independentParticipant, false);
  assert.equal(result.invocation, 'typed-command');
  assert.deepEqual(result.runs.map(run => run.results[0].outcome.value), [9, 26, 10, -6]);
  assert.deepEqual((await readdir(f.output)).sort(), ['PILOT.json', 'pilot-generated']);
  for (const [index, run] of result.runs.entries()) {
    const bytes = await readFile(join(f.output, 'pilot-generated', run.artifact.file));
    assert.deepEqual(bytes, await readFile(f.artifacts[index]));
    assert.equal(sha(bytes), run.artifact.sha256);
  }
});

for (const [label, mutate] of [
  ['missing output', f => f.report.runs.pop()],
  ['wrong result', f => { f.report.runs[3].results[0].outcome.value = 6; }],
  ['wrong setup input', f => { f.report.documents[0].original = '0'.repeat(64); }],
  ['no recovery', f => { f.report.recovered = false; }],
  ['foreign path', f => { f.report.runs[0].project = '../other'; }],
  ['reused run', f => { f.report.runs[1].project = f.report.runs[0].project; }],
  ['changed output', f => writeFile(f.artifacts[1], 'fixture X')],
  ['absent M2 graph digest', async f => {
    const m = JSON.parse(await readFile(f.manifests[2]));
    delete m.graph_sha256;
    await writeFile(f.manifests[2], JSON.stringify(m));
  }],
  ['changed invocation', async f => {
    const m = JSON.parse(await readFile(f.manifests[2]));
    m.invocation.arguments[0].value = false;
    await writeFile(f.manifests[2], JSON.stringify(m));
  }],
]) {
  test('pilot observation rejects ' + label, async t => {
    const f = await fixture(t);
    await mutate(f);
    const result = await f.observe();
    assert.equal(result.status, 'failed');
    assert.equal(result.runs, undefined);
  });
}

test('an exited host without a completion marker is unavailable', async t => {
  const f = await fixture(t);
  assert.equal((await f.observe(false)).status, 'unavailable');
});

test('a blocked supplemental receipt never overwrites an existing file or aborts the host', async t => {
  const f = await fixture(t);
  const file = join(f.output, 'PILOT.json');
  await writeFile(file, '{}', { flag: 'wx' });
  assert.deepEqual(await f.observe(), {});
  assert.equal(await readFile(file, 'utf8'), '{}');
});
