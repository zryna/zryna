import { sha256 } from '../scripts/stability-gates/input.mjs';

const time = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
const wire = value => Buffer.from(JSON.stringify(value) + '\n');
const noClaims = {
  sourceAuthenticated: false, hostAuthenticated: false, runtimeApproved: false, materialsApproved: false,
  ownerExecuted: false, executionApproved: false, proofQualified: false, performanceQualified: false,
};

function emptyTar() {
  const raw = Buffer.alloc(1536);
  raw.write('materials/');
  raw.write('0000555', 100);
  raw.write('0000000', 108);
  raw.write('0000000', 116);
  raw.write('00000000000', 124);
  raw.write('        ', 148);
  raw.write('5', 156);
  raw.write('ustar', 257);
  const sum = raw.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  raw.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return raw;
}

export function prepared(handoff, manifest) {
  const peer = { pid: 1, uid: 0, gid: 0 };
  const info = { ID: 'engine', OSType: 'linux', Architecture: 'x86_64', Driver: 'overlay2', CgroupVersion: '2', CgroupDriver: 'systemd',
    DockerRootDir: '/var/lib/docker', ServerVersion: '28.0.4' };
  const version = { Version: '28.0.4', ApiVersion: '1.48', Os: 'linux', Arch: 'amd64' };
  const observed = (method, path, status, body) => {
    const raw = Buffer.isBuffer(body) ? body : wire(body);
    return { method, path, status, failure: null, peer, rawBase64: raw.toString('base64'),
      rawBytes: raw.length, rawSha256: sha256(raw) };
  };
  const discovery = [observed('GET', '/info', 200, info), observed('GET', '/version', 200, version)];
  const tag = 'zryna418-candidate/lifecycle:' + 'e'.repeat(32);
  const image = { id: 'sha256:' + sha256('image'), layerSha256: sha256('layer') };
  const imageReadback = { Id: image.id, RepoTags: [tag], RootFS: { Type: 'layers', Layers: ['sha256:' + image.layerSha256] },
    Architecture: 'amd64', Os: 'linux', Size: handoff.plan.runtime.bytes };
  const report = (files, sourceBytes, archiveSha256) =>
    ({ files, sourceBytes, archiveSha256, archiveBytes: Math.ceil(sourceBytes / 512) * 512 + 512 });
  const emission = report(handoff.plan.runtime.files, handoff.plan.runtime.bytes, image.layerSha256);
  const nonce = 'f'.repeat(32);
  const selection = { name: 'zryna410-materials-compiler-' + nonce, nonce, createdAt: time(0),
    manifestSha256: sha256(manifest), manifestBytes: manifest.length, files: 10, bytes: handoff.plan.materials.bytes };
  const holderName = 'zryna418-material-seed-' + nonce;
  const holderId = '6'.repeat(64);
  const raw = emptyTar();
  const initialEmptyRoot = { actualEmptyRoot0555: true, name: 'materials', uid: 0, gid: 0, mode: 0o555, bytes: 0,
    members: 1, tarBytes: raw.length, tarSha256: sha256(raw), rawTarBase64: raw.toString('base64') };
  const materials = { selection, holderId, holderName, initialEmptyRoot, holderRemoved: true, writerScan: [],
    emission: report(selection.files, selection.bytes, sha256('material tar')) };
  const volumePath = '/volumes/' + selection.name;
  const volume = { Name: selection.name, Driver: 'local', Scope: 'local', CreatedAt: selection.createdAt,
    Mountpoint: info.DockerRootDir + volumePath + '/_data',
    Labels: { 'zryna410.materials-nonce': nonce, 'zryna410.materials-root': selection.manifestSha256 } };
  const holder = '/containers/' + holderId;
  const importArgs = new URLSearchParams({ fromSrc: '-', repo: 'zryna418-candidate/lifecycle',
    tag: 'e'.repeat(32), platform: 'linux/amd64' });
  for (const change of ['USER 65534:65534', 'ENTRYPOINT ["/lifecycle/supervisor"]', 'CMD ["idle"]', 'WORKDIR /tmp',
    'ENV LANG=C.UTF-8', 'ENV LC_ALL=C.UTF-8', 'ENV TMPDIR=/tmp', 'ENV ZRYNA_PLAYGROUND_TEST_MATERIALS=/materials']) {
    importArgs.append('changes', change);
  }
  const requests = [
    observed('POST', '/images/create?' + importArgs, 200, { status: image.id }),
    observed('GET', '/images/' + image.id + '/json', 200, imageReadback),
    observed('GET', volumePath, 404, {}), observed('GET', '/containers/' + holderName + '/json', 404, {}),
    observed('POST', '/volumes/create', 201, volume),
    observed('POST', '/containers/create?name=' + holderName, 201, { Id: holderId }),
    observed('GET', holder + '/archive?path=%2Fmaterials', 200, raw),
    observed('PUT', holder + '/archive?path=%2Fmaterials&noOverwriteDirNonDir=1', 200, Buffer.alloc(0)),
    observed('DELETE', holder + '?force=0&v=0', 204, Buffer.alloc(0)),
    observed('GET', holder + '/json', 404, { message: 'No such container: ' + holderId }),
    observed('GET', volumePath, 200, volume), observed('GET', '/containers/json?all=1', 200, []),
  ];
  const prep = { format: 'zryna.lifecycle-preparation-observation.v1', flags: noClaims, failure: null,
    tag, image, imageReadback, emission, materials, peer: [peer], requests,
    engineBefore: { info, version }, engineAfter: { info, version } };
  return { prep, discovery, peer, engine: { info, version } };
}


export function nativeFixture(run) {
  const sha = run.head_sha;
  const names = ['cgroup', 'ipc', 'mnt', 'net', 'pid', 'user', 'uts'];
  const links = Object.fromEntries(names.map((name, index) => [name, `${name}:[${10 + index}]`]));
  const mount = { mountId: '1', mountpoint: '/sys/fs/cgroup', options: 'rw', root: '/', superOptions: 'rw' };
  const record = (path, operation, text) => {
    const data = Buffer.from(text);
    return { path, operation, status: 'observed', errno: null, rawHex: data.toString('hex'),
      bytes: data.length, sha256: sha256(data) };
  };
  const read = (path, text) => record(path, 'read', text);
  const subject = pid => ({ pid, files: {
    stat: read(`/proc/${pid}/stat`, `${pid} (fixture) S ${Array(18).fill('0').join(' ')} 8\n`),
    cgroup: read(`/proc/${pid}/cgroup`, '0::/scope\n'),
    mountinfo: read(`/proc/${pid}/mountinfo`, '1 0 0:1 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n'),
    uid_map: read(`/proc/${pid}/uid_map`, '0 0 4294967295\n'),
    gid_map: read(`/proc/${pid}/gid_map`, '0 0 4294967295\n'),
  }, namespaces: Object.fromEntries(names.map(name => [name, record(`/proc/${pid}/ns/${name}`, 'readlink', links[name])])) });
  const projections = Object.fromEntries(Object.entries({
    GITHUB_REPOSITORY: 'zryna/zryna', GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main',
    GITHUB_RUN_ID: String(run.id), GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'lifecycle',
    GITHUB_WORKFLOW_REF: 'zryna/zryna/.github/workflows/native-host-facts.yml@refs/heads/main', GITHUB_WORKFLOW_SHA: sha,
    ImageOS: 'ubuntu24', ImageVersion: '20261231.1.1', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
    ZRYNA_NATIVE_SOURCE_COMMIT: sha, ZRYNA_NATIVE_RUNNER_ENVIRONMENT: 'github-hosted',
  }).map(([key, value]) => [key, { status: 'observed-environment', value }]));
  const absent = ['cgroup.type', 'cpu.max', 'memory.max', 'memory.swap.max', 'pids.max'];
  const controls = Object.fromEntries(absent.map(name => [name, { status: 'unavailable', errno: 2,
    operation: 'read', path: '/sys/fs/cgroup/' + name, reason: 'os-error' }]));
  for (const name of ['cpuset.cpus.effective', 'cpuset.mems.effective']) controls[name] = read('/sys/fs/cgroup/' + name, '0\n');
  const phase = { subjects: { pid1: subject(1), self: subject(17) }, projections, ancestorControls: [{ group: '/', files: controls }],
    mapping: { status: 'visible-canonical-coordinates', mount, memberships: { self: '/scope', pid1: '/scope' },
      scope: 'visible mount boundary only; slash is not proof of global root' } };
  const same = { beforeStartTicks: '8', afterStartTicks: '8', comparison: 'same' };
  const comparison = { cgroup: 'same', mountinfo: 'same', namespaces: Object.fromEntries(names.map(name => [name, 'same'])) };
  const native = wire({ ...noClaims, format: 'zryna.linux-native-host-facts.v1', thresholds: null, baselineAuthority: null,
    observerPid: 17, operations: 100, rawBytes: 1000, limits: { depth: 16, operations: 768, rawBytes: 2097152, seconds: 8 },
    producer: { platform: 'linux', effectiveUid: 0, effectiveGid: 0, python: '3.12.3' }, namespaceDenials: [],
    phases: { before: phase, after: phase }, processEpochs: { self: same, pid1: same },
    rawComparisons: { pid1: comparison, self: comparison } });
  const context = { sha256: sha256(native), pid1Ticks: '8', rootOnlyAbsent: absent,
    mount: { root: mount.root, mountpoint: mount.mountpoint, mountId: mount.mountId },
    namespaces: { pid: links.pid, mnt: links.mnt, cgroup: links.cgroup, user: links.user } };
  return { native, context };
}
