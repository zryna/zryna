import assert from 'node:assert/strict';
import { exact, sha256 } from './input.mjs';
import { verifyLifecycleKernel } from './lifecycle-owner-kernel.mjs';
import { mountRows, verifyMounts } from './lifecycle-owner-mounts.mjs';

function one(rows, label) {
  assert.equal(rows.length, 1, label);
  return rows[0];
}

const UID = '65534:65534';
const ENV = ['LANG=C.UTF-8', 'LC_ALL=C.UTF-8', 'TMPDIR=/tmp', 'ZRYNA_PLAYGROUND_TEST_MATERIALS=/materials'];
const FILES = ['hostname', 'hosts', 'resolv.conf'];
const SCRATCH = { '/input': [2097152, '0555,uid=0,gid=0'], '/output': [2097152, '0700,uid=65534,gid=65534'],
  '/tmp': [67108864, '1777'], '/dev': [1048576, '0755'], '/dev/shm': [1048576, '1777'] };
const LIMITS = [['core', 0], ['fsize', 268435456], ['nofile', 512]];
const MASKS = ['/proc/acpi', '/proc/asound', '/proc/interrupts', '/proc/kcore', '/proc/keys', '/proc/latency_stats',
  '/proc/timer_list', '/proc/timer_stats', '/proc/sched_debug', '/proc/scsi', '/sys/firmware',
  '/sys/devices/virtual/powercap', ...FILES.map(name => '/etc/' + name)];
const ZERO = ['CpuShares', 'NanoCpus', 'BlkioWeight', 'CpuRealtimePeriod', 'CpuRealtimeRuntime',
  'MemoryReservation', 'CpuCount', 'CpuPercent', 'IOMaximumIOps', 'IOMaximumBandwidth', 'OomScoreAdj'];
const LIST = ['CapAdd', 'Devices', 'DeviceRequests', 'DeviceCgroupRules', 'Binds', 'VolumesFrom', 'ExtraHosts',
  'GroupAdd', 'Links', 'Dns', 'DnsOptions', 'DnsSearch', 'BlkioWeightDevice', 'BlkioDeviceReadBps',
  'BlkioDeviceWriteBps', 'BlkioDeviceReadIOps', 'BlkioDeviceWriteIOps'];

function configured(phase, selection) {
  const { configuration, name } = phase;
  const host = configuration.HostConfig;
  const ids = host.CpusetCpus.split(',').map(Number);
  assert.match(host.CpusetCpus, /^(?:0|[1-9]\d{0,3}),(?:0|[1-9]\d{0,3})$/u);
  assert(ids[0] < ids[1] && ids[1] <= 4095, 'selected two CPUs');
  assert(Array.isArray(host.SecurityOpt) && host.SecurityOpt.length === 2);
  const seccomp = host.SecurityOpt[1];
  assert(seccomp?.startsWith('seccomp=') && Buffer.byteLength(seccomp.slice(8)) === 5459);
  assert.equal(sha256(Buffer.from(seccomp.slice(8))), 'bf4a72a0da350e14260d8b1534967de60bb40dff11f088c0eeae3e455c74c33b');
  const config = { Image: selection.image.id, User: UID, Entrypoint: ['/lifecycle/supervisor'], Cmd: ['idle'],
    WorkingDir: '/tmp', Env: ENV, Tty: false, OpenStdin: false, StdinOnce: false, AttachStdin: false,
    AttachStdout: false, AttachStderr: false, Labels: { 'zryna418.lifecycle-owner': name.slice('zryna418-lifecycle-'.length) } };
  const expected = { ReadonlyRootfs: true, NetworkMode: 'none', CapDrop: ['ALL'], Privileged: false, Init: false,
    IpcMode: 'none', CgroupnsMode: 'private', Runtime: 'runc', PidMode: '', UTSMode: '', UsernsMode: '', Memory: 536870912,
    MemorySwap: 536870912, PidsLimit: 32, CpuPeriod: 100000, CpuQuota: 200000, CpusetCpus: ids.join(','),
    OomKillDisable: false, ShmSize: 1048576, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    LogConfig: { Type: 'none', Config: {} }, AutoRemove: false,
    Tmpfs: Object.fromEntries(Object.entries(SCRATCH).map(([path, [size, mode]]) =>
      [path, 'rw,nosuid,' + (path === '/dev' ? 'noexec,dev' : 'nodev,noexec') + ',size=' + size + ',mode=' + mode])),
    Ulimits: LIMITS.map(([Name, Soft]) => ({ Name, Soft, Hard: Soft })),
    SecurityOpt: ['no-new-privileges:true', seccomp], MaskedPaths: MASKS, ReadonlyPaths: ['/proc'],
    Mounts: [{ Type: 'volume', Source: selection.materials.name, Target: '/materials', ReadOnly: true,
      VolumeOptions: { NoCopy: true } }] };
  assert.deepEqual(configuration, { ...config, HostConfig: expected }, 'closed isolated supervisor configuration');
  const empty = Object.fromEntries(LIST.map(key => [key, [null, []]]));
  const defaults = { ...empty, ...Object.fromEntries(ZERO.map(key => [key, [0]])),
    ...Object.fromEntries(['CgroupParent', 'Cgroup', 'ContainerIDFile', 'VolumeDriver', 'Isolation', 'CpusetMems'].map(key => [key, ['']])),
    PortBindings: [null, {}], Sysctls: [null, {}], StorageOpt: [null, {}], MemorySwappiness: [null], ConsoleSize: [[0, 0]],
    PublishAllPorts: [false] };
  function inspect(value) {
    assert.deepEqual([value.Id, value.Name, value.Image, value.Path, value.Args, value.RestartCount,
      value.State.Paused, value.State.Restarting, value.State.OOMKilled, value.State.Error],
      [phase.cid, '/' + name, selection.image.id, '/lifecycle/supervisor', ['idle'], 0, false, false, false, ''],
      'same original isolated supervisor with no process failure');
    const configDefaults = { Hostname: phase.cid.slice(0, 12), Domainname: '', Volumes: null, OnBuild: null,
      Healthcheck: null, ExposedPorts: null, Shell: null, StopSignal: '', StopTimeout: null, ArgsEscaped: false,
      NetworkDisabled: false, MacAddress: '' };
    for (const [key, field] of Object.entries(value.Config))
      assert.deepEqual(field, Object.hasOwn(config, key) ? config[key] : configDefaults[key], 'original process field: ' + key);
    for (const [key, field] of Object.entries(config)) assert.deepEqual(value.Config[key], field);
    for (const [key, field] of Object.entries(expected))
      assert.deepEqual(value.HostConfig[key], key === 'OomKillDisable' && value.HostConfig[key] === null ? null : field);
    for (const [key, field] of Object.entries(value.HostConfig)) {
      if (!Object.hasOwn(expected, key)) assert(defaults[key]?.some(x => JSON.stringify(x) === JSON.stringify(field)), 'unexpected native host authority');
    }
    const material = value.Mounts.filter(x => x.Destination === '/materials');
    assert.equal(material.length, 1);
    assert.deepEqual([material[0].Type, material[0].Name, material[0].Driver, material[0].RW, material[0].Source],
      ['volume', selection.materials.name, 'local', false, '/var/lib/docker/volumes/' + selection.materials.name + '/_data']);
    assert(value.Mounts.every(x => x === material[0] || x.Type === 'tmpfs' && Object.hasOwn(SCRATCH, x.Destination)));
  }
  return { ids, inspect };
}

function verifySnapshot(snapshot, phase, selection, cpus, runtimeFiles) {
  const { pid, ticks, cgroupPath, membership, reads, namespaceLinks: ns } = snapshot;
  const base = '/proc/' + pid + '/';
  assert(Number.isSafeInteger(pid) && pid > 1 && /^[1-9]\d*$/u.test(ticks));
  assert(typeof membership === 'string' && /^0::\/[a-zA-Z0-9._/-]+\n$/u.test(membership) &&
    membership.includes(phase.cid) && cgroupPath === '/sys/fs/cgroup' + membership.slice(3, -1));
  assert.equal(snapshot.cid, phase.cid);
  assert.deepEqual(snapshot.tasks, { procs: [pid], threads: [pid], current: '1\n' });
  assert(Array.isArray(reads) && reads.length > 0 && reads.length <= 16384);
  for (const row of reads) {
    assert(row.path.startsWith('/proc/') || row.path.startsWith('/sys/fs/cgroup/'));
    if (row.errno === null) assert(typeof row.raw === 'string');
    else assert.equal(row.errno, 2, 'only observed missing native kernel entry');
  }
  const raw = path => reads.filter(row => row.path === path && row.errno === null).map(row => row.raw);
  const oneRead = path => one(raw(path), path);
  const rows = oneRead(base + 'status').trimEnd().split('\n').map(line => {
    const split = line.indexOf(':');
    assert(split > 0);
    return [line.slice(0, split), line.slice(split + 1).trim()];
  });
  const fields = new Map(rows);
  assert.equal(fields.size, rows.length, 'unique original process status fields');
  assert.deepEqual([fields.get('Pid'), fields.get('Threads'), fields.get('NoNewPrivs'), fields.get('Seccomp')],
    [String(pid), '1', '1', '2']);
  for (const key of ['Uid', 'Gid']) assert.deepEqual(fields.get(key).split(/\s+/u), Array(4).fill('65534'));
  for (const key of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) assert.equal(fields.get(key), '0000000000000000');
  const ids = fields.get('NSpid').split(/\s+/u);
  assert(ids.length >= 2 && ids.every(x => /^\d+$/u.test(x)) && ids[0] === String(pid) && ids.at(-1) === '1');
  assert([cpus.join(','), cpus[1] === cpus[0] + 1 ? cpus.join('-') : ''].includes(fields.get('Cpus_allowed_list')));
  const limits = oneRead(base + 'limits').split('\n');
  for (const [name, fields] of [['Max core file size', '0 0 bytes'], ['Max file size', '268435456 268435456 bytes'],
    ['Max open files', '512 512 files']]) {
    assert.equal(one(limits.filter(line => line.startsWith(name)), name).slice(name.length).trim().replace(/\s+/gu, ' '), fields);
  }
  for (const key of ['uid_map', 'gid_map']) assert.equal(oneRead(base + key).trim().replace(/\s+/gu, ' '), '0 0 4294967295');
  for (const kind of ['user', 'pid', 'mnt', 'net', 'cgroup']) {
    const self = ns['self/' + kind].actualLink, child = ns[pid + '/' + kind].actualLink;
    assert([self, child].every(x => new RegExp('^' + kind + ':\\[\\d+\\]$', 'u').test(x)));
    assert.equal(self === child, kind === 'user', 'private process namespaces');
  }
  assert.deepEqual(raw(base + 'cgroup'), [membership, membership]);
  assert.deepEqual(raw(cgroupPath + '/cgroup.procs'), Array(2).fill(String(pid) + '\n'));
  assert.deepEqual(raw(cgroupPath + '/cgroup.threads'), Array(2).fill(String(pid) + '\n'));
  assert.deepEqual(raw(cgroupPath + '/pids.current'), ['1\n', '1\n']);
  const host = raw('/proc/self/mountinfo'), inside = raw(base + 'mountinfo');
  assert.deepEqual(host, Array(4).fill(host[0])); assert.deepEqual(inside, Array(2).fill(inside[0]));
  assert.deepEqual(reads.filter(x => x.path.endsWith('/mountinfo')).map(x => x.path),
    ['/proc/self/mountinfo', base + 'mountinfo', '/proc/self/mountinfo', '/proc/self/mountinfo', base + 'mountinfo', '/proc/self/mountinfo']);
  const hostRows = mountRows(host[0]);
  verifyMounts(snapshot, hostRows, mountRows(inside[0]), selection, SCRATCH, runtimeFiles);
  verifyLifecycleKernel(snapshot, phase, selection, cpus, hostRows);
}

export function verifyLifecycleSnapshots(phase, selection, runtimeFiles) {
  const { ids, inspect } = configured(phase, selection);
  const boundaries = [phase.originalInit, ...phase.steps.flatMap(x => [x.before, x.after]), phase.final];
  assert(Array.isArray(phase.kernel) && phase.kernel.length <= 128);
  assert.deepEqual(phase.kernel.filter(x => x.quiescent === true), boundaries, 'ten ordered complete supervisor snapshots');
  const counts = [];
  let pending = 0;
  const init = phase.originalInit;
  for (const snapshot of phase.kernel) {
    for (const key of ['cid', 'pid', 'ticks', 'startedAt', 'membership', 'cgroupPath'])
      assert.equal(snapshot[key], init[key], 'same original supervisor identity: ' + key);
    pending++;
    assert(pending <= 64, 'bounded quiescence reads');
    if (snapshot.quiescent === true) {
      verifySnapshot(snapshot, phase, selection, ids, runtimeFiles);
      assert.deepEqual(snapshot.namespaceLinks, init.namespaceLinks, 'unchanged private namespaces');
      assert.deepEqual(snapshot.mounts, init.mounts, 'stable observed mount/backing identities');
      counts.push(pending);
      pending = 0;
    } else assert(!Object.hasOwn(snapshot, 'quiescent') && Array.isArray(snapshot.reads) && snapshot.reads.length > 0);
  }
  assert.equal(pending, 0);
  return { counts, inspect };
}

export function verifyLifecycleTeardown(phase, reader, inspect) {
  const cleanup = phase.cleanup, path = '/containers/' + phase.cid;
  exact(cleanup, ['confirmed', 'deadline', 'requests', 'wait', 'removed', 'kernel', 'after', 'disposition'], 'complete original cleanup');
  assert(cleanup.confirmed === true && cleanup.removed === true && cleanup.disposition === 'reaped-killed-waited-removed');
  assert(Number.isFinite(cleanup.deadline) && cleanup.deadline > 0);
  const live = reader.take('GET', path + '/json', 200); inspect(live);
  assert.deepEqual([live.State.Running, live.State.StartedAt, live.State.Pid],
    [true, phase.originalInit.startedAt, phase.originalInit.pid]);
  reader.take('POST', path + '/kill?signal=KILL', 204);
  const wait = reader.take('POST', path + '/wait?condition=not-running', 200);
  assert.deepEqual(wait, cleanup.wait);
  assert(Number.isSafeInteger(wait.StatusCode) && (wait.Error == null || wait.Error?.Message === ''));
  const stopped = reader.take('GET', path + '/json', 200); inspect(stopped);
  assert.deepEqual([stopped.State.Status, stopped.State.StartedAt, stopped.State.Running, stopped.State.Pid, stopped.State.ExitCode],
    ['exited', phase.originalInit.startedAt, false, 0, wait.StatusCode]);
  reader.take('DELETE', path + '?force=0&v=0', 204);
  const missing = reader.take('GET', path + '/json', 404);
  exact(missing, ['message'], 'original owned-container absence');
  assert(typeof missing.message === 'string' && missing.message.length > 0 && missing.message.length <= 4096);
  const kernel = cleanup.kernel;
  exact(kernel, ['originalInitAbsent', 'cgroup', 'pidReused', 'cgroupRaw'], 'original post-removal kernel evidence');
  assert(kernel.originalInitAbsent === true && typeof kernel.pidReused === 'boolean' && ['empty', 'removed'].includes(kernel.cgroup));
  const raw = kernel.cgroupRaw, keys = ['cgroup.events', 'cgroup.procs', 'cgroup.threads', 'pids.current'];
  assert(raw && typeof raw === 'object' && !Array.isArray(raw));
  const observed = Object.keys(raw);
  if (kernel.cgroup === 'empty') exact(raw, keys, 'complete empty cgroup evidence');
  else assert(observed.length < keys.length, 'removed group records only the observed read prefix');
  exact(raw, keys.slice(0, observed.length), 'ordered removal can only retain a prefix of cgroup reads');
  for (const key of observed) assert(typeof raw[key] === 'string');
  for (const key of ['cgroup.procs', 'cgroup.threads']) if (Object.hasOwn(raw, key)) assert.equal(raw[key].trim(), '');
  if (Object.hasOwn(raw, 'pids.current')) assert.equal(raw['pids.current'], '0\n');
  if (Object.hasOwn(raw, 'cgroup.events')) {
    const events = raw['cgroup.events'].trimEnd().split('\n').map(line => line.split(/\s+/u));
    assert(events.every(row => row.length === 2) && new Map(events).size === events.length, 'unique original cgroup event records');
    assert.equal(new Map(events).get('populated'), '0', 'original cgroup observed unpopulated');
  }
}
