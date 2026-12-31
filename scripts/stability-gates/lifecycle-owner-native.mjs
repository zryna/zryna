import assert from 'node:assert/strict';
import { exact, sha256 } from './input.mjs';

const namespaces = ['cgroup', 'ipc', 'mnt', 'net', 'pid', 'user', 'uts'];
const bounds = { depth: 16, operations: 768, rawBytes: 2 * 1024 * 1024, seconds: 8 };

function kernel(record, path, operation, maximum) {
  assert.deepEqual([record.path, record.operation, record.status, record.errno],
    [path, operation, 'observed', null], 'original native kernel read: ' + path);
  assert(typeof record.rawHex === 'string' && record.rawHex.length <= maximum * 2 &&
    /^(?:[a-f0-9]{2})+$/u.test(record.rawHex), 'bounded native kernel bytes: ' + path);
  const bytes = Buffer.from(record.rawHex, 'hex');
  assert.deepEqual([record.bytes, record.sha256], [bytes.length, sha256(bytes)], 'native kernel digest: ' + path);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function readSubject(subject, pid) {
  assert.equal(subject.pid, pid, 'exact native kernel subject');
  const stat = kernel(subject.files.stat, `/proc/${pid}/stat`, 'read', 8192);
  assert(stat.startsWith(pid + ' (') && stat.lastIndexOf(') ') > 0, 'native process identity in stat');
  const epoch = stat.slice(stat.lastIndexOf(') ') + 2).trimEnd().split(/\s+/u)[19];
  assert.match(epoch, /^[0-9]+$/u, 'exact native process epoch');
  const cgroup = kernel(subject.files.cgroup, `/proc/${pid}/cgroup`, 'read', 16384);
  const membership = /^0::(\/[A-Za-z0-9_.@+/-]*)\n$/u.exec(cgroup)?.[1];
  assert(membership && (membership === '/' ||
    membership.slice(1).split('/').every(part => part && part !== '.' && part !== '..')),
  'visible native cgroup2 coordinate');
  const mounts = kernel(subject.files.mountinfo, `/proc/${pid}/mountinfo`, 'read', 262144);
  const matches = mounts.trimEnd().split('\n').map(line => line.split(' - ')).filter(([, right]) =>
    right?.startsWith('cgroup2 '));
  assert.equal(matches.length, 1, 'one exact native cgroup2 mount');
  const [left, right] = matches[0];
  const [mountId, , , root, mountpoint, options] = left.split(' ');
  const [, , superOptions] = right.split(' ');
  assert.deepEqual([root, mountpoint], ['/', '/sys/fs/cgroup'], 'canonical cgroup2 mount boundary');
  exact(subject.namespaces, namespaces, 'native namespaces');
  const links = Object.fromEntries(namespaces.map(name => {
    const link = kernel(subject.namespaces[name], `/proc/${pid}/ns/${name}`, 'readlink', 4096);
    assert.match(link, new RegExp('^' + name + ':\\[[0-9]+\\]$', 'u'), 'native namespace identity');
    return [name, link];
  }));
  return { epoch, cgroup, membership, mounts, mount: { mountId, root, mountpoint, options, superOptions }, links };
}

function nativePhase(phase, expected, pid) {
  assert.deepEqual(phase.projections, expected, 'native lifecycle runner and GitHub context');
  exact(phase.subjects, ['self', 'pid1'], 'native process selection');
  const self = readSubject(phase.subjects.self, pid);
  const init = readSubject(phase.subjects.pid1, 1);
  const { mountId: ignoredSelf, ...common } = self.mount;
  const { mountId: ignoredInit, ...other } = init.mount;
  assert.deepEqual(common, other, 'consistent visible self and PID 1 cgroup mounts');
  for (const kind of ['cgroup', 'mnt']) assert.equal(self.links[kind], init.links[kind], 'same native coordinate namespaces');
  assert.deepEqual(phase.mapping, {
    status: 'visible-canonical-coordinates', mount: self.mount,
    memberships: { self: self.membership, pid1: init.membership },
    scope: 'visible mount boundary only; slash is not proof of global root',
  }, 'native coordinates derived from original kernel bytes');
  return { self, pid1: init };
}

function rootControls(phase) {
  const roots = phase.ancestorControls.filter(row => row.group === '/');
  assert.equal(roots.length, 1, 'one original native hierarchy root');
  const resources = ['cpu.max', 'memory.max', 'memory.swap.max', 'pids.max'];
  const controls = ['cgroup.type', 'cpuset.cpus.effective', 'cpuset.mems.effective', ...resources];
  const files = roots[0].files;
  exact(files, controls, 'native root controls');
  const absent = [];
  for (const name of controls) {
    const path = '/sys/fs/cgroup/' + name;
    const row = files[name];
    if (row.status === 'unavailable') {
      assert(name === 'cgroup.type' || resources.includes(name), 'only documented hierarchy-root absences');
      assert.deepEqual([row.path, row.operation, row.errno, row.reason], [path, 'read', 2, 'os-error'],
        'original hierarchy-root ENOENT');
      absent.push(name);
    } else {
      kernel(row, path, 'read', 4096);
    }
  }
  assert(resources.every(name => absent.includes(name)), 'original hierarchy root must lack finite resource controls');
  for (const name of ['uid_map', 'gid_map']) {
    const raw = kernel(phase.subjects.pid1.files[name], '/proc/1/' + name, 'read', 4096);
    assert.deepEqual(raw.trim().split(/\s+/u), ['0', '0', '4294967295'], 'initial native PID 1 identity map');
  }
  return absent.sort();
}

export function verifyLifecycleNative(native, { run, job }, commit, sha256) {
  assert.equal(native.format, 'zryna.linux-native-host-facts.v1');
  for (const claim of ['sourceAuthenticated', 'hostAuthenticated', 'runtimeApproved',
    'executionApproved', 'proofQualified', 'performanceQualified']) assert.equal(native[claim], false);
  assert.equal(native.thresholds, null);
  assert.equal(native.baselineAuthority, null);
  assert.deepEqual(native.limits, bounds, 'native observer budgets');
  assert(Number.isSafeInteger(native.operations) && native.operations > 0 && native.operations <= bounds.operations);
  assert(Number.isSafeInteger(native.rawBytes) && native.rawBytes > 0 && native.rawBytes <= bounds.rawBytes);
  assert(Number.isSafeInteger(native.observerPid) && native.observerPid > 1 && native.observerPid <= 0x7fffffff);
  assert.deepEqual(native.namespaceDenials, [], 'no native namespace observations denied');
  assert.deepEqual([native.producer.platform, native.producer.effectiveUid, native.producer.effectiveGid],
    ['linux', 0, 0], 'rootful Linux native observer');
  assert.match(native.producer.python, /^3\.12\.[0-9]+$/u, 'native host baseline Python');
  assert.deepEqual([job.labels, job.runner_group_id, job.runner_group_name], [['ubuntu-24.04'], 0, 'GitHub Actions'],
    'authenticated Linux runner baseline');
  assert(Number.isSafeInteger(job.runner_id) && job.runner_id > 0 &&
    job.runner_name === 'GitHub Actions ' + job.runner_id, 'authenticated GitHub-hosted runner identity');
  exact(native.phases, ['before', 'after'], 'native observer phases');
  const version = native.phases.before.projections.ImageVersion?.value;
  assert.match(version, /^[0-9]{8}\.[0-9]+\.[0-9]+$/u, 'observed Linux runner image version');
  const repository = 'zryna/zryna', ref = 'refs/heads/main';
  const workflow = '.github/workflows/native-host-facts.yml';
  assert.deepEqual([run.repository.full_name, run.head_sha, run.head_branch, run.path, job.name],
    [repository, commit, 'main', workflow, 'lifecycle'], 'active execute action and source');
  const projections = Object.fromEntries(Object.entries({
    GITHUB_REPOSITORY: repository, GITHUB_SHA: commit, GITHUB_REF: ref, GITHUB_RUN_ID: String(run.id),
    GITHUB_RUN_ATTEMPT: String(run.run_attempt), GITHUB_JOB: job.name, GITHUB_WORKFLOW_REF: `${repository}/${workflow}@${ref}`,
    GITHUB_WORKFLOW_SHA: commit, ImageOS: 'ubuntu24', ImageVersion: version, RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
    ZRYNA_NATIVE_SOURCE_COMMIT: commit, ZRYNA_NATIVE_RUNNER_ENVIRONMENT: 'github-hosted',
  }).map(([key, value]) => [key, { status: 'observed-environment', value }]));
  const first = nativePhase(native.phases.before, projections, native.observerPid);
  const last = nativePhase(native.phases.after, projections, native.observerPid);
  assert.deepEqual(last, first, 'stable original native namespaces, mounts, memberships and epochs');
  const missing = rootControls(native.phases.before);
  assert.deepEqual(rootControls(native.phases.after), missing, 'stable native hierarchy-root absences');
  for (const key of ['self', 'pid1']) {
    const epoch = first[key].epoch;
    assert.deepEqual(native.processEpochs[key], { beforeStartTicks: epoch, afterStartTicks: epoch, comparison: 'same' },
      'native process epoch readback');
    assert.deepEqual(native.rawComparisons[key], {
      cgroup: 'same', mountinfo: 'same', namespaces: Object.fromEntries(namespaces.map(name => [name, 'same'])),
    }, 'native kernel comparison readback');
  }
  const { root, mountpoint, mountId } = first.self.mount;
  return {
    sha256, pid1Ticks: first.pid1.epoch, mount: { root, mountpoint, mountId },
    namespaces: Object.fromEntries(['pid', 'mnt', 'cgroup', 'user'].map(kind => [kind, first.pid1.links[kind]])),
    rootOnlyAbsent: missing,
  };
}
