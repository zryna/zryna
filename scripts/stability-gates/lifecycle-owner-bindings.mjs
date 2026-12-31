// These joins use original capture members which the hosted reader authenticated independently.
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { canonical, exact, sha256 } from './input.mjs';
import { lifecycleMaterialPins } from './lifecycle-owner-inputs.mjs';

const materialPrefix = '/materials/';
const manifestPath = '/resources/materials-manifest.json';
const vendorRoles = ['gcc-14-base', 'libc6', 'libgcc-s1', 'libstdcxx6'];
const digest = /^[a-f0-9]{64}$/u;
const MIB = 1024 * 1024;
const noClaims = ['sourceAuthenticated', 'hostAuthenticated', 'runtimeApproved', 'materialsApproved',
  'ownerExecuted', 'executionApproved', 'proofQualified', 'performanceQualified'];

export function boundedFile(files, path, limit = 256 * 1024) {
  const raw = files.get(path);
  assert(Buffer.isBuffer(raw) && raw.length <= limit, 'missing or oversized lifecycle observation: ' + path);
  return raw;
}

export function jsonBytes(raw, label, compact = false) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  const record = JSON.parse(text);
  assert(record !== null && typeof record === 'object', 'lifecycle JSON record required: ' + label);
  if (compact) assert.equal(text, JSON.stringify(record) + '\n', 'exact producer JSON: ' + label);
  return record;
}

export function observation(files, path, compact = false) {
  return jsonBytes(boundedFile(files, path), path, compact);
}

export const filePin = raw => ({ bytes: raw.length, sha256: sha256(raw) });

export function requireNoClaims(flags) {
  exact(flags, noClaims, 'lifecycle observation flags');
  assert(Object.values(flags).every(flag => flag === false), 'a lifecycle observation cannot grant approval');
}

function captureMember(files, path) {
  return filePin(boundedFile(files, path, 128 * MIB));
}

function checkCapture(capture, source, plan) {
  const done = observation(capture, 'capture-complete.json', true);
  const discovery = observation(capture, 'capture/discovery.json', true);
  const downloads = boundedFile(capture, 'download-selection.json');
  const { artifacts, inputs, tools, raw, command } = plan.prebuild;
  assert.deepEqual(done.source, source, 'capture source');
  assert.deepEqual(discovery.source, source, 'discovery source');
  assert.deepEqual(done.artifacts, artifacts, 'captured selected artifacts');
  assert.deepEqual(discovery.discoveredArtifacts, artifacts, 'Cargo discovery artifact identity');
  assert.deepEqual(discovery.cargoInputs, inputs, 'captured selected Cargo inputs');
  assert.deepEqual({ cargo: discovery.tools.cargo, rustc: discovery.tools.rustc },
    tools, 'captured selected Cargo tools');
  assert.equal(done.assetsSha256, sha256(downloads), 'original capture download selection digest');
  const selectedCommand = observation(capture, 'capture/build.command.json', true);
  assert.equal(selectedCommand.shell, false, 'direct Cargo invocation');
  assert.deepEqual(command, {
    executable: selectedCommand.executable, args: selectedCommand.args,
    cwd: selectedCommand.cwd, environment: selectedCommand.environment,
  }, 'retained build command and launched plan');
  for (const [key, path] of Object.entries({
    metadata: 'metadata-before.stdout.raw', stdout: 'build.stdout.raw', stderr: 'build.stderr.raw',
  })) assert.deepEqual(raw[key], filePin(boundedFile(capture, 'capture/' + path, 16 * MIB)), 'original Cargo ' + key);
  return { done, downloads: jsonBytes(downloads, 'capture downloads', true).downloads };
}

function runtimeOrigin(path, compiler) {
  if (path === compiler) return ['capture', '/input/binaries/compiler'];
  if (path === '/lifecycle/supervisor' || path === '/lifecycle/test') {
    return ['capture', '/input/binaries' + path.slice('/lifecycle'.length)];
  }
  if (path === manifestPath) return ['original-release', '/manifest.json'];
  if (path === '/usr/bin/python3') return ['python-license', '/python/python/bin/python3.12'];
  if (/^\/usr\/lib\/python3\.12\/(?:os\.py|encodings\/[A-Za-z0-9_]+\.py)$/u.test(path)) {
    return ['python-license', '/python/python' + path.slice('/usr'.length)];
  }
  if (path === '/licenses/python.txt') return ['python-license', '/python/python/lib/python3.12/LICENSE.txt'];
  if (path === '/licenses/libc6.txt' || path === '/licenses/gcc-14-base.txt') {
    const pkg = posix.basename(path, '.txt');
    return ['ubuntu-' + pkg, `/${pkg}/usr/share/doc/${pkg}/copyright`];
  }
  if (path === '/lib64/ld-linux-x86-64.so.2') {
    return ['ubuntu-libc6', '/libc6/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2'];
  }
  const lib = /^\/lib\/x86_64-linux-gnu\/(ld-linux-x86-64\.so\.2|lib(?:c|m)\.so\.6|libdl\.so\.2|libpthread\.so\.0|lib(?:rt|util)\.so\.1|libgcc_s\.so\.1|libstdc\+\+\.so\.6)$/u.exec(path)?.[1];
  assert(lib, 'unexpected lifecycle runtime source: ' + path);
  const pkg = lib === 'libgcc_s.so.1' ? 'libgcc-s1' : lib === 'libstdc++.so.6' ? 'libstdcxx6' : 'libc6';
  return ['ubuntu-' + pkg, `/${pkg}/usr${path}${pkg === 'libstdcxx6' ? '.0.33' : ''}`];
}

function checkRuntime(handoff, capture, done, work, manifest) {
  const { plan, runtime, runtimeSources, provenance } = handoff;
  assert.equal(sha256(canonical(runtime)), plan.runtime.sha256, 'complete runtime selection hash');
  assert(runtime.files.length > 0 && runtime.files.length <= 512, 'bounded runtime inventory');
  const runtimeFiles = new Map(runtime.files.map(file => [file.path, file]));
  const total = runtime.files.reduce((bytes, file) => bytes + file.bytes, 0);
  assert.equal(runtimeFiles.size, runtime.files.length, 'unique runtime paths');
  assert.deepEqual([plan.runtime.files, plan.runtime.bytes], [runtimeFiles.size, total], 'runtime count and size');
  assert.deepEqual(runtimeSources, runtime.files.map(({ path }) => {
    const [provenance, relative] = runtimeOrigin(path, plan.prebuild.artifacts.compiler.path);
    return { path, provenance, sourcePath: work + relative };
  }), 'each runtime path binds its physical source and provenance');
  for (const [path, pin] of [
    ['/lifecycle/test', done.artifacts.test], [done.artifacts.compiler.path, done.artifacts.compiler],
    ['/lifecycle/supervisor', done.supervisor], [manifestPath, filePin(manifest)],
  ]) {
    const file = runtimeFiles.get(path);
    assert.deepEqual([file?.bytes, file?.sha256, file?.mode],
      [pin.bytes, pin.sha256, path === manifestPath ? 0o444 : 0o555], 'captured runtime subject: ' + path);
  }
  const license = runtimeFiles.get('/licenses/python.txt');
  assert(license, 'Python license must be in the selected runtime');
  const knownProvenance = {
    capture: { path: work + '/input/capture/discovery.json',
      ...captureMember(capture, 'capture/discovery.json') },
    'original-release': { path: work + '/input/originals/envelope',
      ...captureMember(capture, 'originals/envelope') },
    'python-license': { path: work + '/python/python/lib/python3.12/LICENSE.txt',
      bytes: license.bytes, sha256: license.sha256 },
  };
  for (const pkg of vendorRoles) {
    const path = 'originals/' + pkg;
    knownProvenance['ubuntu-' + pkg] = { path: work + '/input/' + path, ...captureMember(capture, path) };
  }
  assert.deepEqual(provenance, knownProvenance, 'all relocated provenance paths and original bytes');
  return { files: runtime.files.length, bytes: total, sha256: plan.runtime.sha256 };
}

export function materialManifest(pins) {
  const directories = new Set();
  const files = pins.map(({ path, bytes, sha256, mode }) => {
    const name = path.slice(materialPrefix.length);
    for (let dir = posix.dirname(name); dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
    return { path: name, bytes, sha256, mode };
  });
  return Buffer.from(JSON.stringify({
    format: 'zryna.playground-materials.v1', version: 1, role: 'compiler',
    directories: [...directories].sort(), files,
  }));
}

export function verifyLifecycleMaterials({ capture, handoff, authentication, manifest, source, work }) {
  exact(handoff, ['plan', 'planSha256', 'runtime', 'runtimeSources', 'materialSources', 'provenance'], 'lifecycle handoff');
  const { plan, planSha256 } = handoff;
  assert.equal(plan.format, 'zryna.linux-lifecycle-owner-plan.v1', 'lifecycle plan format');
  assert.deepEqual(plan.source, source, 'handoff plan source');
  assert.equal(planSha256, sha256(canonical(plan)), 'exact handoff plan fingerprint');
  const { done, downloads } = checkCapture(capture, source, plan);
  const material = lifecycleMaterialPins();
  const bytes = material.reduce((sum, file) => sum + file.bytes, 0);
  assert.deepEqual(plan.materials.files, material, 'exact ten source material selections');
  assert.equal(plan.materials.bytes, bytes, 'exact material byte total');
  assert.deepEqual(manifest, materialManifest(material), 'complete derived material manifest bytes');
  exact(authentication, ['materialSources', 'archiveSha256', 'source', 'flags', 'scope'], 'material authentication');
  requireNoClaims(authentication.flags);
  const envelope = observation(capture, 'originals/envelope');
  assert.deepEqual(authentication.source, envelope.source, 'authenticated release source as retained');
  const archive = downloads.find(row => row.name === 'archive');
  assert(archive && digest.test(archive.sha256), 'selected release archive pin');
  assert.equal(authentication.archiveSha256, archive.sha256, 'original selected release bytes');
  assert.deepEqual(authentication.materialSources, material.map(({ path }, index) => ({
    path, sourcePath: work + '/material-inputs/member-' + index, provenance: 'original-release',
  })), 'original authenticated physical material sources');
  assert.deepEqual(handoff.materialSources, authentication.materialSources, 'material custody at handoff');
  const runtime = checkRuntime(handoff, capture, done, work, manifest);
  return { runtime, manifest: { ...filePin(manifest), files: material.length, sourceBytes: bytes },
    archiveSha256: archive.sha256, supervisorSha256: done.supervisor.sha256 };
}
