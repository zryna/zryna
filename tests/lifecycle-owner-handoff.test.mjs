import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical, sha256 } from '../scripts/stability-gates/input.mjs';
import { lifecycleMaterialPins } from '../scripts/stability-gates/lifecycle-owner-inputs.mjs';
import { verifyLifecycleHandoff } from '../scripts/stability-gates/lifecycle-owner-handoff.mjs';
import { prepared, nativeFixture } from './lifecycle-owner-handoff-fixture.mjs';

const commit = '1'.repeat(40);
const tree = '2'.repeat(40);
const source = { commit, tree };
const work = '/tmp/zryna-lifecycle-Ab123C';
const apiPrefix = '/repos/zryna/zryna';
const time = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
const pin = raw => ({ bytes: raw.length, sha256: sha256(raw) });
const wire = value => Buffer.from(JSON.stringify(value) + '\n');
const noClaims = {
  sourceAuthenticated: false, hostAuthenticated: false, runtimeApproved: false, materialsApproved: false,
  ownerExecuted: false, executionApproved: false, proofQualified: false, performanceQualified: false,
};

function attempt(role, id, minute) {
  const repository = { id: 1350402316, full_name: 'zryna/zryna', fork: false };
  const run = { id, run_attempt: 1, workflow_id: 100, repository, head_repository: repository,
    path: '.github/workflows/native-host-facts.yml', event: 'workflow_dispatch', head_sha: commit,
    head_branch: 'main', status: 'completed', conclusion: 'success', run_started_at: time(minute),
    check_suite_id: id + 1 };
  const job = { id: id + 2, name: 'lifecycle', run_id: id, run_attempt: 1, head_sha: commit, status: 'completed',
    conclusion: 'success', started_at: time(minute), completed_at: time(minute + 2),
    steps: [{ name: 'Capture immutable lifecycle inputs', status: 'completed', conclusion: 'success' }],
    check_run_url: `https://api.github.com${apiPrefix}/check-runs/${id + 3}`,
    labels: ['ubuntu-24.04'], runner_id: id + 5, runner_group_id: 0, runner_group_name: 'GitHub Actions',
    runner_name: 'GitHub Actions ' + (id + 5) };
  const check = { id: id + 3, app: { slug: 'github-actions' }, head_sha: commit, check_suite: { id: id + 1 },
    status: 'completed', conclusion: 'success', details_url: `https://github.com/zryna/zryna/actions/runs/${id}` };
  const artifact = { id: id + 4, name: `lifecycle-${role}-${commit}-${id}-1`, size_in_bytes: 100,
    digest: 'sha256:' + sha256(role), expired: false, expires_at: time(120), created_at: time(minute + 1),
    workflow_run: { id, repository_id: repository.id, head_repository_id: repository.id, head_sha: commit,
      head_branch: 'main' } };
  return { run, job, check, artifact };
}

function platform(files, capture) {
  const { run, job, artifact, check } = capture;
  const records = [
    [`/actions/runs/${run.id}/attempts/1`, run],
    [`/actions/runs/${run.id}/attempts/1/jobs?per_page=100`, { total_count: 4,
      jobs: [job, { id: 1 }, { id: 2 }, { id: 3 }] }],
    ['/actions/artifacts/' + artifact.id, artifact], ['/check-runs/' + check.id, check],
  ];
  files.set('platform-api.json', wire(records.map(([path, record], index) => {
    const raw = wire(record);
    files.set(`platform-api-${index}.raw`, raw);
    return { method: 'GET', path: apiPrefix + path, status: 200, ...pin(raw) };
  })));
}

function captured(capture) {
  const compiler = { path: '/build/release/compiler', ...pin(Buffer.from('compiler')) };
  const test = { path: '/build/release/test', ...pin(Buffer.from('test')) };
  const supervisor = { path: '/build/binaries/supervisor', ...pin(Buffer.from('supervisor')) };
  const artifacts = { compiler, test };
  const inputs = {};
  const tools = { cargo: { path: '/bin/cargo' }, rustc: { path: '/bin/rustc' } };
  const command = { executable: '/bin/cargo', args: ['build'], cwd: '/src', environment: {} };
  const archiveSha256 = sha256('published archive');
  const releaseSource = { commit: 'c'.repeat(40), tree: 'd'.repeat(40), ref: 'refs/tags/v0.2.3' };
  const files = new Map([
    ['download-selection.json', wire({ downloads: [{ name: 'archive', sha256: archiveSha256 }] })],
    ['originals/envelope', wire({ source: releaseSource })],
    ['capture/discovery.json', wire({ source, cargoInputs: inputs, tools, discoveredArtifacts: artifacts })],
    ['capture/build.command.json', wire({ ...command, shell: false })],
  ]);
  const raw = {};
  for (const [key, name] of Object.entries({ metadata: 'metadata-before', stdout: 'build', stderr: 'build' })) {
    const channel = key === 'stderr' ? 'stderr' : 'stdout';
    const payload = Buffer.from(key);
    files.set(`capture/${name}.${channel}.raw`, payload);
    raw[key] = pin(payload);
  }
  const done = { source, artifacts, supervisor, assetsSha256: sha256(files.get('download-selection.json')) };
  files.set('capture-complete.json', wire(done));
  for (const pkg of ['gcc-14-base', 'libc6', 'libgcc-s1', 'libstdcxx6']) files.set('originals/' + pkg, Buffer.from(pkg));
  capture.files = files;
  return { artifacts, inputs, tools, raw, command, supervisor, releaseSource, archiveSha256 };
}

function materials(capture, c) {
  const pins = lifecycleMaterialPins();
  const bytes = pins.reduce((sum, entry) => sum + entry.bytes, 0);
  const files = pins.map(({ path, ...p }) => ({ path: path.slice('/materials/'.length), ...p }));
  const directories = Array.from(new Set(files.flatMap(({ path }) =>
    path.split('/').slice(1).map((_, i) => path.split('/').slice(0, i + 1).join('/'))))).sort();
  const manifest = Buffer.from(JSON.stringify({ format: 'zryna.playground-materials.v1', version: 1,
    role: 'compiler', directories, files }));
  const materialSources = pins.map(({ path }, i) => ({
    path, sourcePath: `${work}/material-inputs/member-${i}`, provenance: 'original-release',
  }));
  const auth = { materialSources, archiveSha256: c.archiveSha256, source: c.releaseSource, flags: noClaims, scope: 'fixture' };
  const rows = [
    [c.artifacts.compiler.path, '/input/binaries/compiler', c.artifacts.compiler, 0o555, 'capture'],
    ['/licenses/python.txt', '/python/python/lib/python3.12/LICENSE.txt', pin(Buffer.from('license')), 0o444, 'python-license'],
    ['/lifecycle/supervisor', '/input/binaries/supervisor', c.supervisor, 0o555, 'capture'],
    ['/lifecycle/test', '/input/binaries/test', c.artifacts.test, 0o555, 'capture'],
    ['/resources/materials-manifest.json', '/manifest.json', pin(manifest), 0o444, 'original-release'],
  ];
  const runtime = { files: rows.map(([path, , { bytes, sha256 }, mode]) =>
    ({ path, bytes, sha256, mode, kind: 'regular', uid: 0, gid: 0, nlink: 1 })), elf: [], python: {}, support: [] };
  const runtimePin = { files: rows.length, bytes: runtime.files.reduce((sum, file) => sum + file.bytes, 0),
    sha256: sha256(canonical(runtime)) };
  const provenance = {
    capture: { path: work + '/input/capture/discovery.json', ...pin(capture.files.get('capture/discovery.json')) },
    'original-release': { path: work + '/input/originals/envelope', ...pin(capture.files.get('originals/envelope')) },
    'python-license': { path: work + rows[1][1], ...rows[1][2] },
  };
  for (const pkg of ['gcc-14-base', 'libc6', 'libgcc-s1', 'libstdcxx6']) {
    const path = 'originals/' + pkg;
    provenance['ubuntu-' + pkg] = { path: work + '/input/' + path, ...pin(capture.files.get(path)) };
  }
  const { artifacts, inputs, tools, raw, command } = c;
  const plan = { format: 'zryna.linux-lifecycle-owner-plan.v1', source, materials: { files: pins, bytes },
    runtime: runtimePin, prebuild: { artifacts, inputs, tools, raw, command } };
  const handoff = { plan, planSha256: sha256(canonical(plan)), runtime, runtimeSources: rows.map(
    ([path, relative, , , provenance]) => ({ path, sourcePath: work + relative, provenance })), materialSources, provenance };
  return { auth, handoff, manifest };
}

function fixture() {
  const capture = attempt('capture', 101, -10);
  const execute = attempt('execute', 201, -5);
  const c = captured(capture);
  const { auth, handoff, manifest } = materials(capture, c);
  const { prep, discovery, peer, engine } = prepared(handoff, manifest);
  const { native, context } = nativeFixture(execute.run);
  const kernel = () => ({ group: { context } });
  const phases = ['default', 'positive'].map(mode => ({ mode, before: { engine }, after: { engine }, requests: [{ peer }],
    cleanup: { after: { engine }, requests: [{ peer }] }, originalInit: kernel(), final: kernel(),
    kernel: [kernel()], steps: [{ before: kernel(), after: kernel() }] }));
  const pair = { selection: { planSha256: handoff.planSha256, image: prep.image,
    capture: { source, ...c.artifacts, raw: c.raw }, materials: prep.materials.selection, nativeVmSha256: sha256(native) },
  phases };
  const files = new Map([
    ['lifecycle-retention.txt', Buffer.from('retention_root=' + work + '\n')],
    ['authentication.json', wire(auth)], ['handoff.json', wire(handoff)], ['manifest.json', manifest],
    ['preparation.json', wire(prep)], ['engine-discovery.json', wire(discovery)],
    ['native.json', native], ['pair.json', wire(pair)],
    ['driver-result.json', wire({ status: 0, signal: null, error: null })],
    ['driver-stdout.raw', Buffer.alloc(0)], ['driver-stderr.raw', Buffer.alloc(0)],
  ]);
  platform(files, capture);
  return { capture, execute, files, pair, commit, tree };
}

function changePair(input, edit) {
  input.pair = structuredClone(input.pair);
  edit(input.pair);
  input.files.set('pair.json', wire(input.pair));
}

function changeFile(input, name, edit) {
  const json = JSON.parse(input.files.get(name));
  edit(json);
  input.files.set(name, wire(json));
}

test('binds a complete independent capture to the original prepared lifecycle handoff', () => {
  const input = fixture();
  const result = verifyLifecycleHandoff(input);
  assert.equal(result.manifest.files, 10);
  assert.equal(result.runtime.files, 5);
  assert.equal(result.planSha256, input.pair.selection.planSha256);
  assert.equal(result.captureSha256, input.capture.artifact.digest.slice(7));
});

for (const [label, change, reason] of [
  ['another capture digest', f => { f.capture.artifact.digest = 'sha256:' + sha256('wrong'); }, /differs/u],
  ['another execution source', f => { f.execute.run.head_sha = '7'.repeat(40); }, /same Linux source/u],
  ['changed API bytes', f => { f.files.set('platform-api-2.raw', Buffer.from('{}')); }, /original capture API response/u],
  ['arbitrary execution custody path', f => { f.files.set('lifecycle-retention.txt', Buffer.from('retention_root=/tmp/other\n')); }, /custody root/u],
  ['changed Cargo bytes', f => { f.capture.files.set('capture/build.stdout.raw', Buffer.from('wrong')); }, /original Cargo stdout/u],
  ['source substitution in handoff', f => changeFile(f, 'handoff.json', h => { h.runtimeSources[0].sourcePath = '/tmp/replacement'; }), /physical source/u],
  ['changed supervisor', f => changeFile({ files: f.capture.files }, 'capture-complete.json',
    c => { c.supervisor.sha256 = sha256('another supervisor'); }), /captured runtime subject/u],
  ['material authentication self-approval', f => changeFile(f, 'authentication.json',
    a => { a.flags.materialsApproved = true; }), /cannot grant approval/u],
  ['mismatched image layer', f => changeFile(f, 'preparation.json', p => { p.image.layerSha256 = sha256('another layer'); }), /emission/u],
  ['missing material-holder confirmation', f => changeFile(f, 'preparation.json', p => { p.materials.holderRemoved = false; }), /holder removed/u],
  ['reordered material operations', f => changeFile(f, 'preparation.json', p => {
    [p.requests[4], p.requests[5]] = [p.requests[5], p.requests[4]];
  }), /operation ordering/u],
  ['false material TAR metadata with matching descriptors', f => changeFile(f, 'preparation.json', p => {
    const record = p.requests.find(row => row.path.endsWith('/archive?path=%2Fmaterials'));
    const raw = Buffer.from(record.rawBase64, 'base64');
    raw.write('0000755', 100);
    record.rawBase64 = raw.toString('base64');
    record.rawSha256 = sha256(raw);
    p.materials.initialEmptyRoot.rawTarBase64 = record.rawBase64;
    p.materials.initialEmptyRoot.tarSha256 = record.rawSha256;
  }), /empty material directory/u],
  ['missing native host', f => changeFile(f, 'native.json', n => {
    delete n.phases.before.projections.ImageOS;
  }), /native lifecycle runner and GitHub context/u],
  ['different native workflow ref', f => changeFile(f, 'native.json', n => {
    n.phases.after.projections.GITHUB_WORKFLOW_REF.value += '-wrong';
  }), /native lifecycle runner and GitHub context/u],
  ['different native execute run', f => changeFile(f, 'native.json', n => {
    n.phases.before.projections.GITHUB_RUN_ID.value = '900';
  }), /native lifecycle runner and GitHub context/u],
  ['different authenticated execute runner', f => { f.execute.job.labels = ['ubuntu-latest']; }, /runner baseline/u],
  ['another cgroup snapshot context', f => changePair(f, p => {
    p.phases[0].originalInit.group.context.sha256 = sha256('unrelated VM');
  }), /context binds the original native snapshot/u],
  ['another preparation Engine peer', f => changePair(f, p => {
    p.phases[1].cleanup.requests[0].peer = { pid: 3, uid: 0, gid: 0 };
  }), /prepared and executed Engine peer/u],
  ['different Engine identity after execution', f => changePair(f, p => {
    p.phases[0].after.engine.info = { ...p.phases[0].after.engine.info, ID: 'other' };
  }), /prepared and executed Engine identity/u],
  ['unexpected import arguments', f => changeFile(f, 'preparation.json', p => {
    p.requests[0].path += '&fromSrc=another';
  }), /recorded preparation operation/u],
  ['different returned image ID', f => changeFile(f, 'preparation.json', p => {
    const raw = wire({ status: 'sha256:' + sha256('other image') });
    p.requests[0] = { ...p.requests[0], rawBase64: raw.toString('base64'),
      rawBytes: raw.length, rawSha256: sha256(raw) };
  }), /import produced exactly the selected image ID/u],
  ['changed native facts', f => changeFile(f, 'native.json', n => { n.thresholds = 1; }), /strictly equal/u],
  ['unsuccessful driver', f => changeFile(f, 'driver-result.json', d => { d.status = 1; }), /driver completion/u],
]) {
  test('rejects ' + label, () => {
    const input = fixture();
    change(input);
    assert.throws(() => verifyLifecycleHandoff(input), reason);
  });
}
