import assert from 'node:assert/strict';
import { exact } from './input.mjs';

const LEAF = { 'memory.max': '536870912\n', 'memory.swap.max': '0\n', 'pids.max': '32\n',
  'cpu.max': '200000 100000\n', 'cgroup.type': 'domain\n' };
const ABSENT = ['cpu.max', 'memory.max', 'memory.swap.max', 'pids.max'];
const CONTROLS = [...Object.keys(LEAF), 'cpuset.cpus.effective', 'cpuset.mems.effective'];

function stat(raw, pid) {
  const end = raw.lastIndexOf(')');
  const fields = raw.slice(end + 1).trim().split(/\s+/u);
  assert(raw.startsWith(pid + ' (') && end > 0 && fields.length >= 20 &&
    /^[a-z]$/iu.test(fields[0]) && /^\d+$/u.test(fields[1]) && /^\d+$/u.test(fields[19]), 'original process stat');
  return { parent: Number(fields[1]), ticks: fields[19] };
}

function verifyProcesses(snapshot) {
  const { children, pid, ticks, reads } = snapshot;
  exact(children, ['children', 'numericEntries', 'noDeniedReadsSkipped', 'zombiesIncluded', 'childrenReaped'], 'complete child census');
  assert(children.childrenReaped === true && children.zombiesIncluded === true && children.noDeniedReadsSkipped === true);
  assert.deepEqual(children.children, []);
  const stats = reads.filter(row => /^\/proc\/[1-9]\d*\/stat$/u.test(row.path));
  assert(Number.isSafeInteger(children.numericEntries) && children.numericEntries > 0 &&
    children.numericEntries <= 8192 && stats.length === children.numericEntries + 2, 'bounded complete original proc census');
  const path = '/proc/' + pid + '/stat', middle = stats.slice(1, -1);
  assert.equal(new Set(middle.map(row => row.path)).size, children.numericEntries, 'one original read per visible process');
  assert.deepEqual([stats[0].path, stats.at(-1).path], [path, path]);
  assert.equal(stats.filter(row => row.path === path && row.errno === null).length, 3);
  for (const row of stats) {
    if (row.errno === 2) continue;
    const subject = Number(row.path.split('/')[2]);
    assert(subject <= 4294967295);
    const value = stat(row.raw, subject);
    assert.notEqual(value.parent, pid, 'no visible child or zombie of the original supervisor');
    if (subject === pid) assert.equal(value.ticks, ticks, 'same original supervisor process epoch');
  }
  return stat(middle.find(row => row.path === '/proc/1/stat').raw, 1).ticks;
}

function cpuset(raw) {
  assert(typeof raw === 'string' && raw.length <= 4096 && /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*\n$/u.test(raw), 'original bounded cpuset');
  const ids = new Set();
  for (const range of raw.trimEnd().split(',')) {
    const [first, last = first] = range.split('-').map(Number);
    assert(first <= last && last <= 4095, 'bounded original CPU interval');
    for (let id = first; id <= last; id++) {
      assert(!ids.has(id), 'unique original CPU assignment');
      ids.add(id);
    }
  }
  return ids;
}

function verifyCgroups(snapshot, phase, selection, cpus, hostRows, pid1Ticks) {
  const { group, cgroupPath, membership, reads } = snapshot;
  exact(group, ['context', 'membership', 'path', 'ancestors'], 'complete cgroup hierarchy');
  const leaf = phase.before.engine.info.CgroupDriver === 'systemd' ?
    '/system.slice/docker-' + phase.cid + '.scope' : '/docker/' + phase.cid;
  assert.deepEqual([group.path, group.membership, cgroupPath, membership],
    ['/sys/fs/cgroup' + leaf, '0::' + leaf + '\n', '/sys/fs/cgroup' + leaf, '0::' + leaf + '\n']);
  const { context, ancestors } = group;
  exact(context, ['sha256', 'pid1Ticks', 'namespaces', 'mount', 'rootOnlyAbsent'], 'native-VM context');
  assert.deepEqual([context.sha256, context.pid1Ticks], [selection.nativeVmSha256, pid1Ticks]);
  const mounts = hostRows.filter(row => row.filesystem === 'cgroup2');
  assert.equal(mounts.length, 1);
  assert.deepEqual(context.mount, { root: '/', mountpoint: '/sys/fs/cgroup', mountId: String(mounts[0].id) });
  assert.deepEqual([mounts[0].root, mounts[0].target], ['/', '/sys/fs/cgroup']);
  const links = snapshot.namespaceLinks;
  assert.deepEqual(context.namespaces, Object.fromEntries(['pid', 'mnt', 'cgroup', 'user'].map(kind => [kind, links['self/' + kind].actualLink])));
  const missing = new Set(context.rootOnlyAbsent);
  assert.deepEqual([...missing].sort(), context.rootOnlyAbsent);
  assert(ABSENT.every(key => missing.has(key)) && [...missing].every(key => ABSENT.includes(key) || key === 'cgroup.type'));
  assert.deepEqual(ancestors.map(row => row.group), [leaf, leaf.slice(0, leaf.lastIndexOf('/')), '/']);
  for (const { group: node, files } of ancestors) {
    exact(files, CONTROLS, 'complete native cgroup controls');
    for (const key of CONTROLS) {
      const control = files[key], absence = node === '/' && missing.has(key);
      const file = '/sys/fs/cgroup' + (node === '/' ? '' : node) + '/' + key;
      const original = reads.filter(row => row.path === file);
      assert.equal(original.length, node === '/' ? 2 : 1, 'all original control reads');
      assert.deepEqual(original.at(-1).raw ?? null, control.raw);
      assert(original.every(row => row.errno === (absence ? 2 : null)) && control.errno === original.at(-1).errno);
      assert.equal(control.raw === null, absence, 'only documented native root controls may be absent');
    }
    const active = cpuset(files['cpuset.cpus.effective'].raw);
    cpuset(files['cpuset.mems.effective'].raw);
    assert(cpus.every(cpu => active.has(cpu)), 'ancestor admits both selected CPUs');
    if (node === leaf) {
      assert.equal(active.size, cpus.length, 'exact selected leaf CPU assignment');
      for (const [key, raw] of Object.entries(LEAF)) assert.equal(files[key].raw, raw, 'exact native leaf: ' + key);
    }
    for (const [key, floor] of [['memory.max', 536870912], ['pids.max', 32], ['memory.swap.max', 0]]) {
      const raw = files[key].raw;
      assert(raw === null || raw === 'max\n' || /^\d+\n$/u.test(raw) && BigInt(raw) >= BigInt(floor), 'ancestor resource limit: ' + key);
    }
    const cpu = files['cpu.max'].raw;
    if (cpu !== null) {
      assert(/^(?:max|\d+) [1-9]\d*\n$/u.test(cpu));
      const [quota, period] = cpu.trimEnd().split(' ');
      assert(quota === 'max' || BigInt(quota) >= 2n * BigInt(period), 'ancestor CPU bandwidth');
    }
    assert([null, 'domain\n'].includes(files['cgroup.type'].raw), 'supported native domain hierarchy');
  }
}

function verifyNetwork(network) {
  exact(network, ['interfaces', 'ipv4Routes', 'ipv6Routes', 'privateNamespaceLinkVerified', 'namespaceIdentityUnobserved', 'meaning'],
    'complete actual network observations');
  assert(network.privateNamespaceLinkVerified === true && network.namespaceIdentityUnobserved === false);
  assert.equal(network.meaning, 'Actual only-loopback/no-external-routes; unavailable namespace links are not guessed.');
  const interfaces = network.interfaces.trimEnd().split('\n');
  assert.equal(interfaces.length, 3);
  assert.deepEqual(interfaces.slice(0, 2).map(row => row.trim().replace(/\s+/gu, ' ')), [
    'Inter-| Receive | Transmit',
    'face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed',
  ], 'original Linux interface table');
  assert.match(interfaces[2], /^\s*lo:\s*\d+(?:\s+\d+){15}$/u, 'only observed loopback interface');
  const route = network.ipv4Routes.trimEnd();
  assert(!route.includes('\n') && route.replace(/[ \t]+/gu, ' ') ===
    'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT', 'no observed IPv4 route');
  const zero = '0'.repeat(32);
  for (const line of network.ipv6Routes.trimEnd().split('\n').filter(Boolean)) {
    const fields = line.trim().split(/\s+/u);
    assert(fields.length === 10 && fields.at(-1) === 'lo' && [zero, '0'.repeat(31) + '1'].includes(fields[0]) &&
      ['00', '80'].includes(fields[1]) && fields[2] === zero && fields[3] === '00' && fields[4] === zero,
    'no observed IPv6 external destination or next hop');
  }
}

export function verifyLifecycleKernel(snapshot, phase, selection, cpus, hostRows) {
  verifyNetwork(snapshot.network);
  const pid1Ticks = verifyProcesses(snapshot);
  verifyCgroups(snapshot, phase, selection, cpus, hostRows, pid1Ticks);
}