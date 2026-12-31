// Cross-check an authenticated Linux capture and execute handoff without running either payload.
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { exact, sha256 } from './input.mjs';
import { verifyCaptureMetadata } from './lifecycle-private-artifact.mjs';
import { verifyLifecycleNative } from './lifecycle-owner-native.mjs';
import {
  boundedFile, filePin, jsonBytes, observation, requireNoClaims, verifyLifecycleMaterials,
} from './lifecycle-owner-bindings.mjs';

const repo = '/repos/zryna/zryna';
const digest = /^[a-f0-9]{64}$/u;
const oid = /^[a-f0-9]{40}$/u;
const MIB = 1024 * 1024;
const checkUrl = id => 'https://api.github.com' + repo + '/check-runs/' + id;

function originalCapture(capture, execute, files, commit) {
  const { run, job, artifact, check } = capture;
  assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/u);
  const selected = {
    run: run.id, attempt: run.run_attempt, workflowId: run.workflow_id, jobId: job.id,
    checkRunId: check.id, id: artifact.id, branch: 'main', bytes: artifact.size_in_bytes,
    sha256: artifact.digest.slice(7), expiresAt: artifact.expires_at,
  };
  assert.equal(run.head_branch, 'main', 'capture main branch');
  assert.equal(job.check_run_url, checkUrl(check.id), 'authenticated capture job check selection');
  assert.deepEqual([execute.run.path, execute.run.workflow_id, execute.run.head_branch, execute.run.head_sha],
    [run.path, run.workflow_id, 'main', commit], 'same Linux source and workflow for capture and execute');
  assert(execute.run.id !== run.id && execute.job.id !== job.id && execute.artifact.id !== artifact.id,
    'different capture and execute jobs and artifacts');
  assert(Date.parse(job.completed_at) <= Date.parse(execute.run.run_started_at), 'capture precedes execute');

  const paths = [
    `/actions/runs/${selected.run}/attempts/${selected.attempt}`,
    `/actions/runs/${selected.run}/attempts/${selected.attempt}/jobs?per_page=100`,
    '/actions/artifacts/' + artifact.id, '/check-runs/' + check.id,
  ];
  const retained = observation(files, 'platform-api.json', true);
  assert(Array.isArray(retained) && retained.length === paths.length, 'complete four capture API records');
  const [runRecord, jobsRecord, artifactRecord, checkRecord] = retained.map((row, index) => {
    const name = `platform-api-${index}.raw`;
    const raw = boundedFile(files, name, 4 * MIB);
    assert.deepEqual(row, { method: 'GET', path: repo + paths[index], status: 200, ...filePin(raw) },
      'exact original capture API response: ' + name);
    return jsonBytes(raw, name);
  });
  assert.equal(artifactRecord.digest, artifact.digest, 'original capture archive digest differs from live metadata');
  verifyCaptureMetadata(selected, runRecord, jobsRecord, artifactRecord, checkRecord, commit);

  const retainedJob = jobsRecord.jobs.find(row => row.id === job.id);
  for (const key of ['head_sha', 'run_id', 'run_attempt', 'check_run_url', 'started_at', 'completed_at']) {
    assert.equal(retainedJob[key], job[key], 'original capture job agrees with live metadata: ' + key);
  }
  for (const key of ['run_started_at', 'check_suite_id', 'head_branch', 'head_sha']) {
    assert.equal(runRecord[key], run[key], 'original capture attempt agrees with live metadata: ' + key);
  }
  assert.equal(artifactRecord.created_at, artifact.created_at, 'original capture artifact creation');
  assert.equal(checkRecord.details_url, check.details_url, 'original capture check details');
  return selected.sha256;
}

function response(row, method, path, status, peer) {
  assert.deepEqual([row.method, row.path, row.status, row.failure, row.peer],
    [method, path, status, null, peer], 'original preparation API path, result and rootful peer: ' + path);
  assert(typeof row.rawBase64 === 'string' && row.rawBase64.length <= 4 * MIB, 'bounded preparation API bytes');
  const bytes = Buffer.from(row.rawBase64, 'base64');
  assert.equal(row.rawBase64, bytes.toString('base64'), 'complete preparation response encoding');
  assert.deepEqual(filePin(bytes), { bytes: row.rawBytes, sha256: row.rawSha256 }, 'preparation API raw response');
  return bytes;
}

function emission(record, count, bytes) {
  exact(record, ['files', 'sourceBytes', 'archiveBytes', 'archiveSha256'], 'image or material emission');
  assert.deepEqual([record.files, record.sourceBytes], [count, bytes], 'emission uses complete selected sources');
  assert(Number.isSafeInteger(record.archiveBytes) && record.archiveBytes > bytes &&
    record.archiveBytes % 512 === 0 && record.archiveBytes <= 193 * MIB, 'bounded TAR emission');
  assert.match(record.archiveSha256, digest);
}

function custody(prep, discovery, manifest, runtime) {
  const { image, imageReadback, materials } = prep;
  requireNoClaims(prep.flags);
  assert.equal(prep.format, 'zryna.lifecycle-preparation-observation.v1');
  assert.equal(prep.failure, null, 'complete lifecycle preparation');
  assert.match(prep.tag, /^zryna418-candidate\/lifecycle:[a-f0-9]{32}$/u);
  exact(image, ['id', 'layerSha256'], 'prepared image');
  assert.match(image.id, /^sha256:[a-f0-9]{64}$/u);
  emission(prep.emission, runtime.files, runtime.bytes);
  assert.equal(image.layerSha256, prep.emission.archiveSha256, 'image layer binds exact runtime emission');
  assert.deepEqual([imageReadback.Id, imageReadback.RepoTags, imageReadback.RootFS, imageReadback.Architecture,
    imageReadback.Os, imageReadback.Size],
  [image.id, [prep.tag], { Type: 'layers', Layers: ['sha256:' + image.layerSha256] }, 'amd64', 'linux',
    runtime.bytes], 'imported image identity and storage readback');
  const { selection, holderId, holderName, initialEmptyRoot } = materials;
  exact(selection, ['name', 'nonce', 'createdAt', 'manifestSha256', 'manifestBytes', 'files', 'bytes'], 'prepared materials');
  assert.match(selection.nonce, /^[a-f0-9]{32}$/u);
  assert.match(holderId, digest);
  assert.equal(selection.name, 'zryna410-materials-compiler-' + selection.nonce);
  assert.equal(holderName, 'zryna418-material-seed-' + selection.nonce);
  assert(Number.isFinite(Date.parse(selection.createdAt)), 'material volume creation recorded');
  assert.deepEqual([selection.manifestSha256, selection.manifestBytes, selection.files, selection.bytes],
    [manifest.sha256, manifest.bytes, manifest.files, manifest.sourceBytes], 'emitted material identity');
  emission(materials.emission, manifest.files, manifest.sourceBytes);
  assert.equal(materials.holderRemoved, true, 'material seeding holder removed');
  const peer = prep.peer?.[0];
  assert(prep.peer?.length === 1 && peer?.uid === 0 && peer.gid === 0 && peer.pid > 0, 'one retained rootful Engine peer');
  assert(Array.isArray(discovery) && discovery.length === 2, 'exact Engine discovery responses');
  const [info, version] = ['/info', '/version'].map((path, index) =>
    jsonBytes(response(discovery[index], 'GET', path, 200, peer), 'engine discovery'));
  assert(info.OSType === 'linux' && info.Architecture === 'x86_64' && version.Os === 'linux' && version.Arch === 'amd64',
    'original Engine was Linux x64');
  assert(info.Driver === 'overlay2' && info.CgroupVersion === '2' && typeof info.ID === 'string' && info.ID.length > 0,
    'original Engine identity, storage driver and cgroup generation');
  checkPreparationReadbacks(prep, peer, info, version, initialEmptyRoot);
}

function checkEmptyTar(bytes) {
  assert(bytes.length === 1536 && bytes.subarray(512).every(value => value === 0),
    'exact single empty material directory TAR');
  const field = (start, end) => bytes.toString('latin1', start, end).replace(/\0.*$/u, '').trimEnd();
  const octal = (start, end) => {
    const value = field(start, end).trimStart();
    assert.match(value, /^[0-7]+$/u, 'material TAR octal header');
    return Number.parseInt(value, 8);
  };
  assert.match(field(0, 100), /^materials\/?$/u);
  assert.equal(field(157, 257) + field(345, 500), '', 'no material TAR links or overriding prefix');
  assert.deepEqual([octal(100, 108), octal(108, 116), octal(116, 124), octal(124, 136), bytes[156]],
    [0o555, 0, 0, 0, 53], 'ordinary root-owned empty material directory');
  const checksum = bytes.subarray(0, 512).reduce((sum, value, i) => sum + (i >= 148 && i < 156 ? 32 : value), 0);
  assert.equal(octal(148, 156), checksum, 'material TAR header checksum');
}

function engineKey({ info, version }) {
  return [info.ID, info.Driver, info.CgroupDriver, info.CgroupVersion, info.DockerRootDir,
    info.ServerVersion, version.Version, version.ApiVersion];
}

function checkPhaseHandoff(pair, prep, context) {
  assert(Array.isArray(pair.phases) && pair.phases.length === 2, 'two phases use the prepared host');
  const engine = engineKey(prep.engineBefore);
  for (const phase of pair.phases) {
    for (const observation of [phase.before, phase.after, phase.cleanup.after]) {
      assert.deepEqual(engineKey(observation.engine), engine, 'prepared and executed Engine identity and driver');
    }
    for (const requests of [phase.requests, phase.cleanup.requests]) {
      assert(Array.isArray(requests) && requests.length > 0 && requests.length <= 512, 'bounded execution Engine requests');
      for (const request of requests) assert.deepEqual(request.peer, prep.peer[0], 'prepared and executed Engine peer');
    }
    for (const sample of [phase.originalInit, phase.final, ...phase.kernel,
      ...phase.steps.flatMap(step => [step.before, step.after])]) {
      assert.deepEqual(sample.group.context, context, 'execution cgroup context binds the original native snapshot');
    }
  }
}

function checkPreparationReadbacks(prep, peer, info, version, empty) {
  const { materials, image } = prep;
  assert(Array.isArray(prep.requests) && prep.requests.length <= 512, 'bounded preparation request inventory');
  let cursor = -1;
  const find = (method, path, status) => {
    const matching = prep.requests.filter(item => item.method === method && item.path === path && item.status === status);
    assert.equal(matching.length, 1, 'one recorded preparation operation: ' + path);
    const position = prep.requests.indexOf(matching[0]);
    assert(position > cursor, 'original preparation operation ordering: ' + path);
    cursor = position;
    return response(matching[0], method, path, status, peer);
  };
  const [repo, tag] = prep.tag.split(':');
  const changes = ['USER 65534:65534', 'ENTRYPOINT ["/lifecycle/supervisor"]', 'CMD ["idle"]', 'WORKDIR /tmp',
    'ENV LANG=C.UTF-8', 'ENV LC_ALL=C.UTF-8', 'ENV TMPDIR=/tmp', 'ENV ZRYNA_PLAYGROUND_TEST_MATERIALS=/materials'];
  const importPath = '/images/create?' + new URLSearchParams([
    ['fromSrc', '-'], ['repo', repo], ['tag', tag], ['platform', 'linux/amd64'],
    ...changes.map(value => ['changes', value]),
  ]);
  const imported = find('POST', importPath, 200);
  const results = new TextDecoder('utf-8', { fatal: true }).decode(imported).trimEnd().split(/\r?\n/u)
    .map(line => jsonBytes(Buffer.from(line), 'original image import result'));
  assert(results.length <= 512 && results.every(row => !Array.isArray(row) && !('error' in row) && !('errorDetail' in row)),
    'successful original image import');
  assert.deepEqual(results.map(row => row.status).filter(status => /^sha256:[a-f0-9]{64}$/u.test(status)),
    [image.id], 'original import produced exactly the selected image ID');
  const imagePath = '/images/' + image.id + '/json';
  assert.deepEqual(jsonBytes(find('GET', imagePath, 200), imagePath), prep.imageReadback, 'original image readback');
  const volumePath = '/volumes/' + materials.selection.name;
  const holder = '/containers/' + materials.holderName;
  jsonBytes(find('GET', volumePath, 404), 'volume initially absent');
  jsonBytes(find('GET', holder + '/json', 404), 'holder initially absent');
  const createdVolume = jsonBytes(find('POST', '/volumes/create', 201), 'new material volume');
  const createdHolder = jsonBytes(find('POST', '/containers/create?name=' + materials.holderName, 201), 'new material holder');
  assert.equal(createdHolder.Id, materials.holderId, 'created material holder identity');
  const id = '/containers/' + materials.holderId;
  const emptyRaw = find('GET', id + '/archive?path=%2Fmaterials', 200);
  assert.deepEqual([empty.actualEmptyRoot0555, empty.name, empty.uid, empty.gid, empty.mode, empty.bytes, empty.members,
    empty.tarBytes, empty.tarSha256, empty.rawTarBase64],
  [true, 'materials', 0, 0, 0o555, 0, 1, emptyRaw.length, sha256(emptyRaw), emptyRaw.toString('base64')],
  'material staging archive started empty');
  checkEmptyTar(emptyRaw);
  assert.equal(find('PUT', id + '/archive?path=%2Fmaterials&noOverwriteDirNonDir=1', 200).length, 0,
    'material archive was accepted without extra response bytes');
  assert.equal(find('DELETE', id + '?force=0&v=0', 204).length, 0, 'holder removed without forcing');
  const absent = jsonBytes(find('GET', id + '/json', 404), 'holder removal readback');
  assert(typeof absent.message === 'string' && absent.message.includes(materials.holderId),
    'holder absence response names the exact holder');
  const { selection } = materials;
  const volume = jsonBytes(find('GET', volumePath, 200), 'material volume readback');
  assert.deepEqual(volume, createdVolume, 'exact volume identity persists through holder removal');
  assert.deepEqual([volume.Name, volume.Driver, volume.Scope, volume.CreatedAt, volume.Labels],
    [selection.name, 'local', 'local', selection.createdAt, {
      'zryna410.materials-nonce': selection.nonce, 'zryna410.materials-root': selection.manifestSha256,
    }], 'retained volume names the exact selected material');
  const listed = jsonBytes(find('GET', '/containers/json?all=1', 200), 'complete material writer scan');
  assert(Array.isArray(listed) && listed.length <= 512, 'bounded material writer inventory');
  const ids = listed.map(row => row.Id).sort();
  assert(ids.every(id => digest.test(id)) && new Set(ids).size === ids.length, 'unique material writer scan');
  assert.deepEqual(ids, materials.writerScan, 'material writer scan covers every listed container');
  const mountpoint = volume.Mountpoint;
  assert.equal(mountpoint, posix.join(info.DockerRootDir, 'volumes', selection.name, '_data'),
    'the selected material backing path');
  for (const id of ids) {
    const container = jsonBytes(find('GET', '/containers/' + id + '/json', 200), 'inspected material writer');
    assert(container.Id === id && Array.isArray(container.Mounts) && container.Mounts.length <= 64,
      'exact material writer inspection');
    for (const { RW, Type, Name, Source } of container.Mounts) {
      assert.equal(typeof RW, 'boolean');
      if (!RW || Type === 'tmpfs') continue;
      assert(typeof Source === 'string' && Source.startsWith('/') && posix.normalize(Source) === Source,
        'canonical backing path for every writable mount');
      assert(Name !== selection.name && Source !== mountpoint && !Source.startsWith(mountpoint + '/') &&
        !mountpoint.startsWith(Source.replace(/\/$/u, '') + '/'), 'no listed overlapping material writer');
    }
  }
  for (const record of [prep.engineBefore, prep.engineAfter]) {
    assert.deepEqual(engineKey(record), engineKey({ info, version }), 'same Engine throughout preparation');
  }
}

export function verifyLifecycleHandoff({ capture, execute, files, pair, commit, tree }) {
  assert.match(commit, oid);
  assert.match(tree, oid);
  assert(files instanceof Map && capture.files instanceof Map, 'original capture and execute observations required');
  const captureSha256 = originalCapture(capture, execute, files, commit);
  const marker = boundedFile(files, 'lifecycle-retention.txt', 128).toString('utf8');
  const work = /^retention_root=(\/tmp\/zryna-lifecycle-[A-Za-z0-9]{6})\n$/u.exec(marker)?.[1];
  assert(work && marker === 'retention_root=' + work + '\n', 'original execution custody root');
  assert.deepEqual(observation(files, 'driver-result.json', true), { status: 0, signal: null, error: null }, 'driver completion');
  for (const channel of ['stdout', 'stderr']) {
    assert.equal(boundedFile(files, `driver-${channel}.raw`, 0).length, 0, 'empty successful driver ' + channel);
  }
  const handoff = observation(files, 'handoff.json', true);
  const authentication = observation(files, 'authentication.json', true);
  const source = { commit, tree };
  const bound = verifyLifecycleMaterials({
    capture: capture.files, handoff, authentication, manifest: boundedFile(files, 'manifest.json'), source, work,
  });
  const prep = observation(files, 'preparation.json');
  custody(prep, observation(files, 'engine-discovery.json'), bound.manifest, bound.runtime);
  const nativeRaw = boundedFile(files, 'native.json');
  const nativeSha256 = sha256(nativeRaw);
  const context = verifyLifecycleNative(jsonBytes(nativeRaw, 'native machine facts'), execute, commit, nativeSha256);
  const pairRaw = boundedFile(files, 'pair.json', 16 * MIB);
  assert.deepEqual(pair, jsonBytes(pairRaw, 'original lifecycle pair'), 'supplied pair is the original receipt');
  const { artifacts, raw } = handoff.plan.prebuild;
  assert.deepEqual(pair.selection, {
    planSha256: handoff.planSha256, image: prep.image, capture: { source, ...artifacts, raw },
    materials: prep.materials.selection, nativeVmSha256: nativeSha256,
  }, 'execution uses the exact prepared image, materials, native facts and captured plan');
  checkPhaseHandoff(pair, prep, context);
  return {
    captureSha256, planSha256: handoff.planSha256, runtime: bound.runtime, manifest: bound.manifest,
    archiveSha256: bound.archiveSha256, supervisorSha256: bound.supervisorSha256, image: prep.image,
  };
}
