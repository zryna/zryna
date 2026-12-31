import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sha = raw => createHash('sha256').update(raw).digest('hex');
const token = n => String(n).padStart(64, '0');
const bytes = data => ({ base64: data.toString('base64'), bytes: data.length, sha256: sha(data) });
const uid = '65534:65534';
const env = ['LANG=C.UTF-8', 'LC_ALL=C.UTF-8', 'TMPDIR=/tmp', 'ZRYNA_PLAYGROUND_TEST_MATERIALS=/materials'];
const start = '2026-01-01T00:00:01Z';
const zero = '0001-01-01T00:00:00Z';
const testName = 'authenticated_large_provider_stages_then_compiles_and_removes_owned_stage';
const normal = ['inherited_one_mib_hard_limit_rejects_before_material_creation',
  'malformed_request_stops_before_material_capture_on_each_host'];
const timeout = ['--test-threads=1', '--color', 'never'];
const files = ['hostname', 'hosts', 'resolv.conf'];
const scratch = { '/input': [2097152, '0555,uid=0,gid=0'], '/output': [2097152, '0700,uid=65534,gid=65534'],
  '/tmp': [67108864, '1777'], '/dev': [1048576, '0755'], '/dev/shm': [1048576, '1777'] };
const seccomp = readFileSync(new URL('../examples/playground/restricted/daemon/cli-parity/compiler-seccomp.json', import.meta.url), 'utf8');

function parent(selection, nonce) {
  return {
    Image: selection.image.id, User: uid, Entrypoint: ['/lifecycle/supervisor'], Cmd: ['idle'],
    WorkingDir: '/tmp', Env: env, Tty: false, OpenStdin: false, StdinOnce: false, AttachStdin: false,
    AttachStdout: false, AttachStderr: false, Labels: { 'zryna418.lifecycle-owner': nonce },
    HostConfig: { ReadonlyRootfs: true, NetworkMode: 'none', CapDrop: ['ALL'], Privileged: false, Init: false,
      IpcMode: 'none', CgroupnsMode: 'private', Runtime: 'runc', PidMode: '', UTSMode: '', UsernsMode: '',
      Memory: 536870912, MemorySwap: 536870912, PidsLimit: 32, CpuPeriod: 100000, CpuQuota: 200000,
      CpusetCpus: '0,1', OomKillDisable: false, ShmSize: 1048576, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
      LogConfig: { Type: 'none', Config: {} }, AutoRemove: false,
      Tmpfs: Object.fromEntries(Object.entries(scratch).map(([path, [size, mode]]) =>
        [path, 'rw,nosuid,' + (path === '/dev' ? 'noexec,dev' : 'nodev,noexec') + ',size=' + size + ',mode=' + mode])),
      Ulimits: [['core', 0], ['fsize', 268435456], ['nofile', 512]].map(([Name, value]) => ({ Name, Soft: value, Hard: value })),
      SecurityOpt: ['no-new-privileges:true', 'seccomp=' + seccomp],
      MaskedPaths: ['/proc/acpi', '/proc/asound', '/proc/interrupts', '/proc/kcore', '/proc/keys', '/proc/latency_stats',
        '/proc/timer_list', '/proc/timer_stats', '/proc/sched_debug', '/proc/scsi', '/sys/firmware',
        '/sys/devices/virtual/powercap', ...files.map(x => '/etc/' + x)],
      ReadonlyPaths: ['/proc'], Mounts: [{ Type: 'volume', Source: selection.materials.name, Target: '/materials',
        ReadOnly: true, VolumeOptions: { NoCopy: true } }] },
  };
}

function snapshot(cid, pid, selection) {
  const group = '/system.slice/docker-' + cid + '.scope';
  const cgroupPath = '/sys/fs/cgroup' + group;
  const prefix = '/var/lib/docker/containers/' + cid + '/';
  const paths = ['/', '/var', '/var/lib', '/var/lib/docker', '/var/lib/docker/containers', prefix.slice(0, -1)];
  const metadata = [...paths, ...files.map(x => prefix + x)].map((path, index) => ({
    path, st_dev: '2049', st_ino: String(index + 1), st_uid: '0',
    st_mode: String(path.startsWith(prefix) ? 0o100644 : 0o040755), st_nlink: '1', st_mtime_ns: '100', st_ctime_ns: '100',
  }));
  const mounts = {};
  function add(path, filesystem, options, device = '0:2', root = '/', source = filesystem, superOptions = ['rw']) {
    mounts[path] = { id: Object.keys(mounts).length + 1, parentId: path === '/' ? 0 : 1, device, root, options, filesystem, source, superOptions };
    return mounts[path];
  }
  add('/', 'overlay', ['ro']);
  add('/proc', 'proc', ['ro', 'nosuid', 'nodev', 'noexec']);
  add('/sys', 'sysfs', ['ro']);
  add('/sys/fs/cgroup', 'cgroup2', ['ro'], '0:3', group);
  add('/materials', 'ext4', ['ro'], '8:1', '/var/lib/docker/volumes/' + selection.materials.name + '/_data', '/dev/root');
  for (const [path, [size]] of Object.entries(scratch)) {
    add(path, 'tmpfs', ['rw', 'nosuid', 'noexec', ...(path === '/dev' ? [] : ['nodev'])],
      '0:4', '/', 'tmpfs', ['rw', 'size=' + size / 1024 + 'k']);
  }
  const backing = { filesystem: 'ext4', source: '/dev/root' };
  for (const name of files) {
    const target = '/etc/' + name, dev = mounts['/dev'];
    const mount = add(target, 'tmpfs', ['rw', 'nosuid', 'noexec'], dev.device, '/null', 'tmpfs', dev.superOptions);
    const base = { id: mount.id + 50, parentId: 1, device: '8:1', root: prefix + name, options: ['ro'],
      filesystem: backing.filesystem, source: backing.source, superOptions: ['rw'] };
    mount.parentId = base.id;
    mount.stack = { base, effectiveId: mount.id };
    mount.nativeBacking = { ...backing, hostRootDevice: '8:1', metadata };
  }
  const inside = Object.entries(mounts).flatMap(([target, row]) => (row.stack ? [row.stack.base, row] : [row])
    .map(entry => [entry.id, entry.parentId, entry.device, entry.root, target, entry.options.join(','),
      '-', entry.filesystem, entry.source, entry.superOptions.join(',')].join(' '))).join('\n') + '\n';
  const host = '20 0 8:1 / / rw - ext4 /dev/root rw\n21 20 0:3 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n' +
    '22 20 0:2 / /proc rw,nosuid,nodev,noexec - proc proc rw\n';
  const reads = [];
  const read = (path, raw) => reads.push({ path, raw, errno: null });
  const proc = '/proc/' + pid + '/';
  const membership = '0::' + group + '\n';
  read(proc + 'status', [
    'Pid: ' + pid, 'Threads: 1', 'NoNewPrivs: 1', 'Seccomp: 2', 'Uid: 65534 65534 65534 65534',
    'Gid: 65534 65534 65534 65534', 'NSpid: ' + pid + ' 1', 'Cpus_allowed_list: 0-1',
    ...['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map(key => key + ': 0000000000000000'),
  ].join('\n') + '\n');
  read(proc + 'limits', 'Max core file size 0 0 bytes\nMax file size 268435456 268435456 bytes\nMax open files 512 512 files\n');
  for (const key of ['uid_map', 'gid_map']) read(proc + key, '0 0 4294967295\n');
  const absence = ['cgroup.type', 'cpu.max', 'memory.max', 'memory.swap.max', 'pids.max'];
  const controls = { 'memory.max': '536870912\n', 'memory.swap.max': '0\n', 'pids.max': '32\n',
    'cpu.max': '200000 100000\n', 'cgroup.type': 'domain\n', 'cpuset.cpus.effective': '0-1\n', 'cpuset.mems.effective': '0\n' };
  function controlRows(node) {
    return Object.fromEntries(Object.entries(controls).map(([key, raw]) => {
      const path = '/sys/fs/cgroup' + (node === '/' ? '' : node) + '/' + key;
      const errno = node === '/' && absence.includes(key) ? 2 : null;
      reads.push(errno ? { path, errno } : { path, raw, errno });
      return [key, { raw: errno ? null : raw, errno }];
    }));
  }
  controlRows('/');
  const ancestors = [group, '/system.slice', '/'].map(group => ({ group, files: controlRows(group) }));
  const stat = (id, parent, ticks) => id + ' (supervisor) S ' + parent + ' 0'.repeat(17) + ' ' + ticks + '\n';
  read(proc + 'stat', stat(pid, 1, 100));
  read('/proc/1/stat', stat(1, 0, 90));
  read(proc + 'stat', stat(pid, 1, 100));
  read(proc + 'stat', stat(pid, 1, 100));
  for (let index = 0; index < 2; index++) {
    read('/proc/self/mountinfo', host); read(proc + 'mountinfo', inside); read('/proc/self/mountinfo', host);
    read(proc + 'cgroup', membership);
    for (const [leaf, raw] of [['cgroup.procs', pid + '\n'], ['cgroup.threads', pid + '\n'], ['pids.current', '1\n']])
      read(cgroupPath + '/' + leaf, raw);
  }
  const namespaceLinks = {};
  for (const kind of ['user', 'pid', 'mnt', 'net', 'cgroup']) {
    namespaceLinks['self/' + kind] = { actualLink: kind + ':[1]' };
    namespaceLinks[pid + '/' + kind] = { actualLink: kind + ':[' + (kind === 'user' ? 1 : pid) + ']' };
  }
  const namespaces = Object.fromEntries(['pid', 'mnt', 'cgroup', 'user'].map(kind => [kind, namespaceLinks['self/' + kind].actualLink]));
  const context = { sha256: selection.nativeVmSha256, pid1Ticks: '90', namespaces,
    mount: { root: '/', mountpoint: '/sys/fs/cgroup', mountId: '21' }, rootOnlyAbsent: absence };
  return { pid, cid, startedAt: start, reads, ticks: '100', group: { context, path: cgroupPath, membership, ancestors },
    membership, cgroupPath, namespaceLinks, mounts,
    network: { interfaces: 'Inter-| Receive | Transmit\n face |bytes packets errs drop fifo frame compressed multicast|' +
      'bytes packets errs drop fifo colls carrier compressed\nlo:' + ' 0'.repeat(16) + '\n',
    ipv4Routes: 'Iface\tDestination\tGateway Flags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n', ipv6Routes: '',
    privateNamespaceLinkVerified: true, namespaceIdentityUnobserved: false,
      meaning: 'Actual only-loopback/no-external-routes; unavailable namespace links are not guessed.' },
    tasks: { procs: [pid], threads: [pid], current: '1\n' },
    children: { children: [], numericEntries: 2, childrenReaped: true, zombiesIncluded: true, noDeniedReadsSkipped: true }, quiescent: true };
}

function record(method, path, status, body, request = null) {
  const raw = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined ? '' : JSON.stringify(body));
  const paths = ['/var/run/docker.sock', '/run/docker.sock'];
  const socket = { dev: 1, ino: 10, uid: 0, gid: 0, mode: 0o140660, ctimeNs: '100' };
  const peer = { pid: 1, uid: 0, gid: 0, ticks: '90', socket };
  const row = path => ({ path, st_dev: '1', st_ino: '10', st_uid: '0', st_gid: '0',
    st_mode: String(socket.mode), st_ctime_ns: socket.ctimeNs });
  const connection = { parents: ['/', '/var', '/var/run', '/run'].map(path => ({ ...row(path), st_mode: String(0o040755) })),
    before: paths.map(row), after: paths.map(row), peer: { pid: 1, uid: 0, gid: 0, name: paths[0], nameKind: 'str',
      nameHex: Buffer.from(paths[0]).toString('hex') } };
  return { method, path, request, status, failure: null, connection, peer, rawBase64: raw.toString('base64'),
    rawBytes: raw.length, rawSha256: sha(raw) };
}

function runAudit(requests, selection, containers) {
  const info = { ID: 'example-engine', ServerVersion: '28.0', OSType: 'linux', CgroupDriver: 'systemd',
    DockerRootDir: '/var/lib/docker', CgroupVersion: '2',
    MemoryLimit: true, SwapLimit: true, PidsLimit: true, CpuCfsPeriod: true, CpuCfsQuota: true };
  const version = { Version: info.ServerVersion };
  const image = { Id: selection.image.id, Os: 'linux', Architecture: 'amd64',
    RootFS: { Layers: ['sha256:' + selection.image.layerSha256] } };
  const materials = selection.materials;
  const root = '/var/lib/docker/volumes/' + materials.name + '/_data';
  const volume = { Name: materials.name, Driver: 'local', Mountpoint: root, CreatedAt: materials.createdAt,
    Labels: { 'zryna410.materials-nonce': materials.nonce, 'zryna410.materials-root': materials.manifestSha256 } };
  const materialMetadata = Array.from({ length: 29 }, (_, i) => ({ path: i ? root + '/example-' + i : root,
    dev: 1, ino: i + 1, mode: 0o040755 }));
  const listedContainers = containers.map(item => ({ Id: item.Id }));
  for (const [route, data] of [['/info', info], ['/version', version], ['/images/' + image.Id + '/json', image],
    ['/volumes/' + volume.Name, volume], ['/containers/json?all=1', listedContainers],
    ...containers.map(x => ['/containers/' + x.Id + '/json', x])]) requests.push(record('GET', route, 200, data));
  return { engine: { info, version }, image, volume, materialMetadata, listedContainers, inspectedContainers: containers };
}

function prepareStep(phase, step, eid, selection, init) {
  const positive = phase.mode === 'positive';
  const bootstrap = [
    'import os,resource,sys',
    'assert os.getuid()==os.geteuid()==os.getgid()==os.getegid()==65534',
    'assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode',
    'for kind,value in [(resource.RLIMIT_CORE,0),(resource.RLIMIT_FSIZE,268435456),(resource.RLIMIT_NOFILE,512)]:',
    '    assert resource.getrlimit(kind)==(value,value)',
    "print('LIFECYCLE-PYTHON-BOOTSTRAP-1')", '',
  ].join('\n');
  const [Cmd, text] = step.startsWith('audit-') ?
    [[selection.capture.compiler.path, '--audit-materials'],
      JSON.stringify({ version: 1, rootSha256: selection.materials.manifestSha256, files: 10, bytes: 133968848 }) + '\n'] :
    step === 'python-bootstrap' ? [['/usr/bin/python3', '-I', '-S', '-B', '-c', bootstrap], 'LIFECYCLE-PYTHON-BOOTSTRAP-1\n'] :
      [['/lifecycle/test', ...(positive ? ['--ignored', '--exact', testName] : []), ...timeout],
        '\nrunning ' + (positive ? '1 test\ntest ' + testName + ' ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 2' :
          '3 tests\ntest ' + testName + ' ... ignored, requires independently authenticated installed materials and owned native parent envelope\n' +
          normal.map(x => 'test ' + x + ' ... ok\n').join('') + '\ntest result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0') +
        ' filtered out; finished in 0.00s\n\n'];
  const request = { AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false,
    Privileged: false, User: uid, WorkingDir: '/tmp', Env: env, Cmd };
  const initial = { ID: eid, Running: false, ExitCode: null, ProcessConfig: { entrypoint: Cmd[0], arguments: Cmd.slice(1),
    privileged: false, tty: false, user: uid }, OpenStdin: false, OpenStdout: true, OpenStderr: true, ContainerID: phase.cid };
  const final = { ...initial, ExitCode: 0 };
  const out = Buffer.from(text), header = Buffer.alloc(8);
  header[0] = 1; header.writeUInt32BE(out.length, 4);
  const wire = Buffer.concat([header, out]);
  const exec = '/exec/' + eid;
  phase.requests.push(record('POST', '/containers/' + phase.cid + '/exec', 201, { Id: eid }, request),
    record('GET', exec + '/json', 200, initial), record('POST', exec + '/start', 200, wire, { Detach: false, Tty: false }),
    record('GET', exec + '/json', 200, final));
  return { step, before: init, request, execId: eid, initial, wireBase64: wire.toString('base64'), wireBytes: wire.length,
    wireSha256: sha(wire), capture: { stdout: bytes(out), stderr: bytes(Buffer.alloc(0)) }, final, after: init };
}

function phase(mode, pid, selection) {
  const nonce = token(pid).slice(-32), cid = token(pid), name = 'zryna418-lifecycle-' + nonce;
  const configuration = parent(selection, nonce), { HostConfig, ...Config } = configuration;
  const originalInit = snapshot(cid, pid, selection), path = '/containers/' + cid;
  const current = { Id: cid, Name: '/' + name, Image: selection.image.id, Path: '/lifecycle/supervisor',
    Args: ['idle'], RestartCount: 0, Config, HostConfig, Mounts: [{
      Type: 'volume', Name: selection.materials.name, Driver: 'local', RW: false,
      Source: '/var/lib/docker/volumes/' + selection.materials.name + '/_data', Destination: '/materials',
    }] };
  const initial = { ...current, State: { Status: 'created', Running: false, Pid: 0, StartedAt: zero,
    FinishedAt: zero, Paused: false, Restarting: false, OOMKilled: false, Error: '' } };
  const running = { ...current, State: { ...initial.State, Status: 'running', Running: true, StartedAt: start, Pid: pid } };
  const stopped = { ...current, State: { ...running.State, Status: 'exited', Running: false, Pid: 0, ExitCode: 137 } };
  const requests = [], before = runAudit(requests, selection, []);
  const data = { mode, name, deadline: 10, createAttempted: true, requests, kernel: [], steps: [],
    completed: true, configuration, before, cid, initial, originalInit };
  requests.push(record('POST', '/containers/create?name=' + name, 201, { Id: cid, Warnings: null }, configuration),
    record('GET', path + '/json', 200, initial), record('POST', path + '/start', 204));
  function observe() { requests.push(record('GET', path + '/json', 200, running)); data.kernel.push(originalInit); }
  observe();
  for (const [i, step] of ['audit-before', 'python-bootstrap', 'test', 'audit-after'].entries()) {
    observe();
    data.steps.push(prepareStep(data, step, token(pid * 10 + i), selection, originalInit));
    observe();
  }
  data.after = runAudit(requests, selection, [running]); observe(); data.final = originalInit;
  const wait = { StatusCode: 137 };
  const cleanup = [record('GET', path + '/json', 200, running), record('POST', path + '/kill?signal=KILL', 204),
    record('POST', path + '/wait?condition=not-running', 200, wait), record('GET', path + '/json', 200, stopped),
    record('DELETE', path + '?force=0&v=0', 204), record('GET', path + '/json', 404, { message: 'Not found' })];
  data.cleanup = { confirmed: true, deadline: 12, requests: cleanup, wait, removed: true,
    kernel: { originalInitAbsent: true, cgroup: 'removed', pidReused: false, cgroupRaw: {} },
    after: runAudit(cleanup, selection, []), disposition: 'reaped-killed-waited-removed' };
  return data;
}

export function fixture() {
  const selection = { planSha256: token(11), nativeVmSha256: token(13),
    image: { id: 'sha256:' + token(17), layerSha256: token(19) },
    capture: { source: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) },
      compiler: { path: '/work/lifecycle/capture/target/release/zryna-playground-compiler', bytes: 1, sha256: token(23) },
      test: { path: '/work/lifecycle/capture/target/release/deps/lifecycle-1234567890abcdef', bytes: 1, sha256: token(29) },
      raw: Object.fromEntries(['metadata', 'stdout', 'stderr'].map(key => [key, { bytes: 1, sha256: token(6) }])) },
    materials: { name: 'zryna410-materials-compiler-' + 'c'.repeat(32), nonce: 'c'.repeat(32),
      createdAt: zero, manifestSha256: token(31), manifestBytes: 1, files: 10, bytes: 133968848 } };
  return JSON.parse(JSON.stringify({ format: 'zryna.private-lifecycle-pair.v1', observationMode: 'private-native-observation',
    completed: true, status: 'captured-lifecycle-pair', sourceAuthenticated: false, hostAuthenticated: false,
    runtimeApproved: false, executionApproved: false, proofQualified: false, performanceQualified: false,
    baselineAuthority: null, thresholds: null, selection, phases: [phase('default', 101, selection), phase('positive', 102, selection)] }));
}
