// Reconstitute the private plan from original bytes and the independently checked source tree.
import assert from 'node:assert/strict';
import { canonical, exact, MAX_LOG, sha256 } from './input.mjs';
import { recordedJson, verifyMember } from './lifecycle-owner-archives.mjs';
import { createLifecycleOwnerPlan, lifecycleMaterialPins } from './lifecycle-owner-inputs.mjs';
import { selectLifecycleCrates } from './lifecycle-owner-materials.mjs';
import { validateBinary } from './release-build-input.mjs';
import { CENSUS_LIMITS } from './source-census-v2.mjs';

const ROOT = '/home/runner/work/zryna/zryna';
const BASE = '/home/runner/work/_temp/lifecycle';
const TARGET = 'x86_64-unknown-linux-gnu';
const OUTPUT = BASE + '/capture/target';
const RUST = '/home/runner/.rustup/toolchains/1.97.1-' + TARGET + '/bin';
const COMMANDS = ['cargo-version', 'rustc-version', 'rustc-sysroot', 'rustc-target-libdir',
  'metadata-before', 'tree-before', 'build', 'metadata-after', 'tree-after'];
const ENV = {
  PATH: RUST + ':/usr/bin:/bin', HOME: '/home/runner', CARGO_HOME: '/home/runner/.cargo',
  RUSTUP_HOME: '/home/runner/.rustup', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', RUSTC: RUST + '/rustc',
  RUSTUP_TOOLCHAIN: '1.97.1', CARGO_TARGET_DIR: OUTPUT, CARGO_NET_OFFLINE: 'true',
  CARGO_BUILD_JOBS: '2', CARGO_INCREMENTAL: '0', CARGO_TERM_COLOR: 'never',
};
const fingerprint = value => sha256(canonical(value));

function successful(termination) {
  const { elapsedMs, ...status } = termination;
  assert(Number.isFinite(elapsedMs) && elapsedMs >= 0);
  assert.deepEqual(status, { exitCode: 0, error: null, signal: null });
  return status;
}

function replayCommands(read, tools) {
  const args = {
    'cargo-version': ['--version'], 'rustc-version': ['-vV'],
    'rustc-sysroot': ['--print', 'sysroot'], 'rustc-target-libdir': ['--print', 'target-libdir'],
    metadata: ['metadata', '--format-version=1', '--locked', '--offline', '--filter-platform', TARGET],
    tree: ['tree', '--locked', '--offline', '--target', TARGET, '--package', 'zryna-playground-compiler',
      '--edges', 'normal,build', '--prefix', 'none', '--format', '{p}'],
  };
  let build;
  for (const name of COMMANDS) {
    const { timeoutMs, shell, ...command } = recordedJson(read(name + '.command.json'));
    assert.equal(timeoutMs, name === 'build' ? 1_200_000 : 120_000);
    assert.equal(shell, false);
    const result = recordedJson(read(name + '.result.json'));
    const termination = successful(result.termination);
    const stdout = read(name + '.stdout.raw'), stderr = read(name + '.stderr.raw');
    verifyMember(stdout, result.stdout);
    verifyMember(stderr, result.stderr);
    if (name === 'build') build = { command, termination, stdout, stderr };
    else {
      const key = name.replace(/-(before|after)$/u, '');
      const executable = (key.startsWith('rustc') ? tools.rustc : tools.cargo).path;
      assert.deepEqual(command, { executable, args: args[key], cwd: ROOT, environment: ENV });
      assert.equal(stderr.length, 0);
    }
  }
  return build;
}

export function replayCensus(read, side, source) {
  const record = recordedJson(read('source-' + side + '.json'));
  const { manifestSha256, shards, ...identity } = record;
  assert.deepEqual(identity, { ...source, limits: CENSUS_LIMITS, protocol: 's418-private-source-census-v2' });
  const prefix = 'source-' + side + '/';
  const manifest = read(prefix + 'manifest.json');
  assert.equal(sha256(manifest), manifestSha256);
  assert.deepEqual(recordedJson(manifest), { ...identity, shards });
  assert(Array.isArray(shards) && shards.length > 0 && shards.length <= 256);
  let rows = 0;
  const inventory = shards.map((pin, i) => {
    assert.equal(pin.path, 'inventory-' + String(i).padStart(4, '0') + '.txt');
    const bytes = read(prefix + pin.path);
    assert(bytes.length > 0 && bytes.length <= CENSUS_LIMITS.shardBytes);
    verifyMember(bytes, pin);
    const count = bytes.toString().split('\n').length - 1;
    assert.equal(pin.records, count);
    rows += count;
    return bytes;
  });
  assert.equal(rows, source.files);
  assert.equal(sha256(Buffer.concat(inventory)), source.inventorySha256, 'original source inventory');
}

function verifyCrates(read, lock, upstreamLicense) {
  const metadata = read('metadata-before.stdout.raw'), tree = read('tree-before.stdout.raw');
  assert(metadata.equals(read('metadata-after.stdout.raw')) && tree.equals(read('tree-after.stdout.raw')));
  const graph = selectLifecycleCrates({ sourceRoot: ROOT, cargoLock: lock, cargoTree: tree,
    metadata: recordedJson(metadata, MAX_LOG) });
  const cache = recordedJson(read('cache-closure-before.json'));
  assert.deepEqual(cache.graph, graph.proof);
  assert.deepEqual(cache.tree, graph.tree);
  assert.deepEqual(recordedJson(read('tree-before.json')), graph.tree);
  assert.deepEqual(cache.cacheProof.map(item => [item.identity, item.crateSha256]),
    graph.external.map(({ pin }) => [pin.name + '-' + pin.version, pin.crateSha256]));
  const expected = graph.external.flatMap(({ pin }) => pin.files.map(f => ({
    path: f.path, bytes: f.size, sha256: f.sha256,
  })));
  const order = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
  assert.deepEqual(cache.licenses.sort(order), expected.sort(order), 'all original package licenses');
  const upstream = sha256(upstreamLicense);
  assert(expected.some(pin => pin.sha256 === upstream));
  for (const pin of expected) {
    for (const side of ['before', 'after']) verifyMember(read('licenses-' + side + '/' + pin.path), pin);
  }
}

function verifySupervisor(files, pin, material) {
  const cc = recordedJson(files.get('cc-command.json'));
  assert.equal(fingerprint(cc), 'c000bce536feaaaef14e6b4571fe7234c691e76584609fd9dc82e6fe1a9e9357',
    'fixed compiler, flags, supervisor source and system header');
  for (const file of cc.before.slice(1)) {
    assert(file.path.startsWith(ROOT + '/'));
    verifyMember(material(file.path.slice(ROOT.length + 1)), file);
  }
  successful(recordedJson(files.get('cc-result.json')));
  for (const channel of ['stdout', 'stderr']) assert.equal(files.get('cc-' + channel + '.raw').length, 0);
  assert.equal(pin.path, BASE + '/binaries/supervisor');
  verifyMember(files.get('binaries/supervisor'), pin);
}

function verifyRuntime(runtime, artifacts, supervisor) {
  const fixed = structuredClone(runtime);
  const targets = ['/lifecycle/test', artifacts.compiler.path];
  for (const row of fixed.files) {
    if (row.path === '/lifecycle/supervisor') {
      assert.equal(row.sha256, supervisor.sha256);
      assert.equal(row.bytes, supervisor.bytes);
    }
    // These two subjects vary by revision and are checked against the actual Cargo outputs.
    if (targets.includes(row.path)) {
      delete row.sha256;
      delete row.bytes;
    }
  }
  assert.equal(fingerprint(fixed), '509f9e066d934e8c0a0922292c8bcf4ece8019d7e4cc5b5f68218db577ff5118',
    'reviewed runtime closure, metadata and supervisor');
}

export function replayPrebuild(files, expectedSource, material, handoff) {
  const used = new Set();
  function read(name) {
    const key = 'capture/' + name;
    const data = files.get(key);
    assert(Buffer.isBuffer(data) && data.length <= MAX_LOG, 'missing or oversized capture record');
    used.add(key);
    return data;
  }
  const source = { commit: expectedSource.commit, tree: expectedSource.tree };
  const complete = recordedJson(files.get('capture-complete.json'));
  exact(complete, ['source', 'artifacts', 'supervisor', 'rawCapture', 'assetsSha256'], 'complete capture');
  assert.deepEqual(complete.source, source);
  const discovery = recordedJson(read('discovery.json'));
  assert.equal(discovery.format, 'zryna.lifecycle-local-prebuild-discovery.v1');
  assert.equal(discovery.observationMode, 'local-observed-capture');
  assert.deepEqual(discovery.source, source);
  assert.deepEqual(discovery.commands, COMMANDS);
  assert.deepEqual(discovery.environment, ENV);
  assert.equal(discovery.targetDirectory, OUTPUT);
  for (const name of ['rawValidated', 'unchangedSource', 'cacheValidatedBeforeAfter']) assert.equal(discovery[name], true);
  for (const name of ['sourceAuthenticated', 'proofQualified', 'ownerExecuted', 'executionApproved',
    'performanceQualified', 'testExecuted', 'runtimeApproved', 'hostAuthenticated', 'issueClosed',
    'toolsOriginAuthenticated', 'artifactsIndependentlyApproved']) assert.equal(discovery[name], false);
  const { cargo, rustc } = discovery.tools;
  const tools = { cargo, rustc };
  assert.equal(fingerprint(tools), '1c7bb12bc53f83f58219b5297723267955d567bc2a8dd9c7169619e726fc6fcb',
    'reviewed Linux Cargo and Rust compiler bytes');
  const cargoInputs = {};
  for (const [key, file] of [['lock', 'Cargo.lock'], ['manifest', 'Cargo.toml']]) {
    const b = material(file);
    cargoInputs[key] = { path: ROOT + '/' + file, bytes: b.length, sha256: sha256(b) };
  }
  assert.deepEqual(discovery.cargoInputs, cargoInputs);
  const artifacts = complete.artifacts;
  assert.deepEqual(discovery.discoveredArtifacts, artifacts);
  assert.deepEqual(recordedJson(read('artifacts-discovered.json')), artifacts);
  const pins = recordedJson(read('artifact-pins.json'));
  for (const name of ['compiler', 'test']) {
    const pin = pins[name], bytes = files.get('binaries/' + name);
    validateBinary(pin, TARGET);
    verifyMember(bytes, artifacts[name]);
    verifyMember(bytes, pin);
    assert.equal(pin.path, artifacts[name].path);
    assert.equal(bytes.subarray(0, 128).toString('hex'), pin.prefixHex);
  }
  const input = recordedJson(read('input.json'));
  assert.deepEqual(input, { source, root: ROOT, environment: ENV, output: BASE + '/capture',
    upstreamLicense: BASE + '/upstream-license', observationMode: discovery.observationMode,
    tools: { cargo: cargo.path, rustc: rustc.path, git: '/usr/bin/git' } });
  const configuration = {};
  for (const side of ['before', 'after']) {
    replayCensus(read, side, expectedSource);
    configuration[side] = recordedJson(read('configuration-' + side + '.json'));
    assert.deepEqual(recordedJson(read('inputs-' + side + '.json')), { source, inputs: cargoInputs, tools: discovery.tools });
    assert.deepEqual(recordedJson(read('workspace-' + side + '.json')), { exactSecurityInputsMatched: true });
  }
  for (const key of ['source', 'configuration', 'inputs', 'cache-closure', 'workspace', 'tree']) {
    assert(read(key + '-before.json').equals(read(key + '-after.json')), 'prebuild snapshot drift');
  }
  verifySupervisor(files, complete.supervisor, material);
  verifyRuntime(handoff.runtime, artifacts, complete.supervisor);
  const both = value => ({ before: value, after: value });
  const expected = { source, root: ROOT, targetDirectory: OUTPUT, cargoInputs, tools, artifacts,
    environment: ENV, runtimeSha256: fingerprint(handoff.runtime), cpus: [0, 1] };
  const capture = { ...replayCommands(read, tools), artifacts, source: both(source), tools: both(tools),
    inputs: both(cargoInputs), configuration, metadata: read('metadata-before.stdout.raw'),
    versions: { cargo: read('cargo-version.stdout.raw'), rustc: read('rustc-version.stdout.raw') } };
  const plan = createLifecycleOwnerPlan({ expected, capture, materials: lifecycleMaterialPins(), runtime: handoff.runtime });
  assert.deepEqual(handoff.plan, plan, 'reconstructed capture must match the executed plan');
  verifyCrates(read, material('Cargo.lock'), files.get('upstream-license'));
  assert.deepEqual([...files.keys()].filter(n => n.startsWith('capture/')).sort(), [...used].sort(),
    'no extra capture files');
}
