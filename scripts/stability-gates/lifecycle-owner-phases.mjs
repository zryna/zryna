// Offline replay of the fixed Linux pair. The caller authenticates the original archive and source.
import assert from 'node:assert/strict';
import { TextDecoder } from 'node:util';
import { exact, sha256 } from './input.mjs';
import { replayTarget } from './required-owner-rust.mjs';
import { verifyLifecycleSnapshots, verifyLifecycleTeardown } from './lifecycle-owner-snapshots.mjs';

const NAME = 'authenticated_large_provider_stages_then_compiles_and_removes_owned_stage';
const ORDINARY = ['inherited_one_mib_hard_limit_rejects_before_material_creation',
  'malformed_request_stops_before_material_capture_on_each_host'];
const STEPS = ['audit-before', 'python-bootstrap', 'test', 'audit-after'];
const ENV = ['LANG=C.UTF-8', 'LC_ALL=C.UTF-8', 'TMPDIR=/tmp', 'ZRYNA_PLAYGROUND_TEST_MATERIALS=/materials'];
const UID = '65534:65534';
const HEX = /^[a-f0-9]{64}$/u;
const OID = /^[a-f0-9]{40}$/u;
const ALIASES = ['/var/run/docker.sock', '/run/docker.sock'];
const FLAGS = ['sourceAuthenticated', 'hostAuthenticated', 'runtimeApproved', 'executionApproved',
  'proofQualified', 'performanceQualified'];
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BOOTSTRAP = [
  'import os,resource,sys',
  'assert os.getuid()==os.geteuid()==os.getgid()==os.getegid()==65534',
  'assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode',
  'for kind,value in [(resource.RLIMIT_CORE,0),(resource.RLIMIT_FSIZE,268435456),(resource.RLIMIT_NOFILE,512)]:',
  '    assert resource.getrlimit(kind)==(value,value)',
  "print('LIFECYCLE-PYTHON-BOOTSTRAP-1')", '',
].join('\n');

function bytes(encoded, length, hash, maximum) {
  assert(Number.isSafeInteger(length) && length >= 0 && length <= maximum, 'bounded original response');
  assert.equal(typeof encoded, 'string');
  assert.equal(encoded.length, 4 * Math.ceil(length / 3), 'encoded byte count');
  const raw = Buffer.from(encoded, 'base64');
  assert.equal(raw.toString('base64'), encoded, 'original canonical base64');
  assert.equal(raw.length, length, 'original byte count');
  assert.equal(sha256(raw), hash, 'original response digest');
  return raw;
}

function requestReader(requests, peer) {
  assert(Array.isArray(requests) && requests.length > 0 && requests.length <= 128, 'bounded Engine requests');
  let offset = 0;
  return {
    nextPath: () => requests[offset]?.path,
    take(method, path, status, request = null, output = 'json') {
      const row = requests[offset++];
      exact(row, ['method', 'path', 'request', 'status', 'failure', 'peer', 'connection',
        'rawBase64', 'rawBytes', 'rawSha256'], 'original Engine request');
      assert.deepEqual([row.method, row.path, row.status, row.request, row.failure], [method, path, status, request, null],
        'exact Engine request and status: ' + path);
      assert.deepEqual(row.peer, peer, 'unchanged native Engine peer');
      const { before, after, parents, peer: connected } = row.connection;
      assert.deepEqual(before?.map(x => x.path), ALIASES, 'native socket aliases');
      assert.deepEqual(before, after, 'stable root socket');
      assert.deepEqual(parents?.map(x => x.path), ['/', '/var', '/var/run', '/run']);
      for (const parent of parents) {
        assert.equal(parent.st_uid, '0'); assert.equal(Number(parent.st_mode) & 0o170022, 0o040000);
      }
      assert(ALIASES.includes(connected.name) && connected.nameKind === 'str');
      assert.equal(connected.nameHex, Buffer.from(connected.name).toString('hex'));
      assert.deepEqual([connected.pid, connected.uid, connected.gid], [peer.pid, peer.uid, peer.gid]);
      for (const socket of before) {
        assert.deepEqual([socket.st_dev, socket.st_ino, socket.st_uid, socket.st_gid, socket.st_mode, socket.st_ctime_ns],
          [peer.socket.dev, peer.socket.ino, peer.socket.uid, peer.socket.gid, peer.socket.mode, peer.socket.ctimeNs].map(String),
          'observed socket metadata');
      }
      const raw = bytes(row.rawBase64, row.rawBytes, row.rawSha256, 262144);
      if (status === 204) assert.equal(raw.length, 0, 'complete empty no-content response');
      else if (output === 'wire') return raw;
      else return JSON.parse(utf8.decode(raw));
    },
    finished() { assert.equal(offset, requests.length, 'complete ordered Engine records'); },
  };
}

function verifyAudit(reader, audit, selection, expectedCid) {
  exact(audit, ['engine', 'image', 'volume', 'materialMetadata', 'listedContainers', 'inspectedContainers'], 'material audit');
  const info = reader.take('GET', '/info', 200), version = reader.take('GET', '/version', 200);
  assert.deepEqual(audit.engine, { info, version });
  assert(info.ID && info.ServerVersion === version.Version && info.CgroupVersion === '2' && info.OSType === 'linux');
  assert(['systemd', 'cgroupfs'].includes(info.CgroupDriver) && info.DockerRootDir === '/var/lib/docker');
  for (const name of ['MemoryLimit', 'SwapLimit', 'PidsLimit', 'CpuCfsPeriod', 'CpuCfsQuota']) assert.equal(info[name], true);
  const { image, materials } = selection;
  assert.deepEqual(reader.take('GET', '/images/' + image.id + '/json', 200), audit.image);
  assert.deepEqual([audit.image.Id, audit.image.Os, audit.image.Architecture, audit.image.RootFS?.Layers],
    [image.id, 'linux', 'amd64', ['sha256:' + image.layerSha256]]);
  const mount = info.DockerRootDir + '/volumes/' + materials.name + '/_data';
  assert.deepEqual(reader.take('GET', '/volumes/' + materials.name, 200), audit.volume);
  assert.deepEqual([audit.volume.Name, audit.volume.Driver, audit.volume.Mountpoint, audit.volume.CreatedAt,
    audit.volume.Labels?.['zryna410.materials-nonce'], audit.volume.Labels?.['zryna410.materials-root']],
  [materials.name, 'local', mount, materials.createdAt, materials.nonce, materials.manifestSha256]);
  assert.deepEqual(reader.take('GET', '/containers/json?all=1', 200), audit.listedContainers);
  assert(Array.isArray(audit.listedContainers) && audit.listedContainers.length <= 512);
  const ids = audit.listedContainers.map(item => item.Id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(audit.inspectedContainers.length, ids.length, 'every container inspected');
  for (const [i, cid] of ids.entries()) {
    assert.match(cid, HEX);
    const state = reader.take('GET', '/containers/' + cid + '/json', 200);
    assert.deepEqual(state, audit.inspectedContainers[i]);
    assert.equal(state.Id, cid);
    assert(Array.isArray(state.Mounts) && state.Mounts.length <= 64);
    for (const entry of state.Mounts) {
      assert.equal(typeof entry.RW, 'boolean');
      if (!entry.RW || entry.Type === 'tmpfs') continue;
      assert(entry.Source?.startsWith('/') && !/\/(?:[.]{1,2})(?:\/|$)/u.test(entry.Source));
      assert(['bind', 'volume'].includes(entry.Type) && entry.Name !== materials.name &&
        entry.Source !== mount && !entry.Source.startsWith(mount + '/') &&
        !mount.startsWith(entry.Source.replace(/\/$/u, '') + '/'), 'no observed material writer');
    }
  }
  if (expectedCid) assert(ids.includes(expectedCid), 'running parent present in material audit');
  assert(Array.isArray(audit.materialMetadata) && audit.materialMetadata.length === 29, 'complete material backing metadata');
  assert.equal(new Set(audit.materialMetadata.map(x => x.path)).size, 29);
  assert(audit.materialMetadata.some(x => x.path === mount), 'material backing root');
  for (const entry of audit.materialMetadata) {
    exact(entry, ['path', 'dev', 'ino', 'mode'], 'material backing identity');
    assert(entry.path === mount || entry.path.startsWith(mount + '/') ||
      mount.startsWith(entry.path.replace(/\/$/u, '') + '/'));
    assert(Number.isSafeInteger(entry.dev) && Number.isSafeInteger(entry.ino) && entry.ino > 0);
    assert([0o040000, 0o100000].includes(entry.mode & 0o170000), 'ordinary material backing');
  }
}

function verifyCommand(raw, mode, step, selection) {
  const chunks = [];
  for (let i = 0; i < raw.length;) {
    assert(i + 8 <= raw.length && raw[i] === 1 && raw.subarray(i + 1, i + 4).equals(Buffer.alloc(3)),
      'complete stdout-only Engine frames');
    const length = raw.readUInt32BE(i + 4);
    assert(length > 0 && length <= 65536 && chunks.length < 1024 && i + 8 + length <= raw.length, 'complete bounded attached frame');
    chunks.push(raw.subarray(i + 8, i + 8 + length)); i += 8 + length;
  }
  const body = Buffer.concat(chunks);
  assert(body.length > 0 && body.length <= 65536, 'bounded original stdout');
  exact(step.capture, ['stdout', 'stderr'], 'attached capture streams');
  for (const [key, actual] of [['stdout', body], ['stderr', Buffer.alloc(0)]]) {
    const retained = step.capture[key];
    exact(retained, ['base64', 'bytes', 'sha256'], 'attached capture descriptor');
    assert.deepEqual(bytes(retained.base64, retained.bytes, retained.sha256, 139264), actual);
  }
  const text = utf8.decode(body);
  if (step.step === 'python-bootstrap') {
    assert.equal(text, 'LIFECYCLE-PYTHON-BOOTSTRAP-1\n');
  } else if (step.step === 'test') {
    assert(text.startsWith('\nrunning ' + (mode === 'default' ? '3 tests\n' : '1 test\n')) && text.endsWith('\n\n'));
    const lines = text.split('\n').filter(Boolean);
    const { rows, counts } = replayTarget(text);
    assert.equal(lines.length, rows.length + 2);
    if (mode === 'default') {
      assert.deepEqual(counts, { passed: 2, failed: 0, ignored: 1, measured: 0, filtered: 0 });
      assert.deepEqual(new Map(rows.map(row => [row.name, row.outcome])),
        new Map([...ORDINARY.map(name => [name, 'ok']), [NAME, 'ignored']]));
      assert(lines.includes('test ' + NAME + ' ... ignored, requires independently authenticated installed materials and owned native parent envelope'));
    } else {
      assert.deepEqual(counts, { passed: 1, failed: 0, ignored: 0, measured: 0, filtered: 2 });
      assert.deepEqual(rows, [{ name: NAME, outcome: 'ok' }]);
    }
  } else {
    assert.equal(text, JSON.stringify({ version: 1, rootSha256: selection.materials.manifestSha256,
      files: 10, bytes: 133968848 }) + '\n', 'exact installed material inventory audit');
  }
}

function verifyStep(reader, phase, step, selection, execIds) {
  assert.match(step.execId, HEX); assert(!execIds.has(step.execId)); execIds.add(step.execId);
  const base = ['/lifecycle/test', '--test-threads=1', '--color', 'never'];
  if (phase.mode === 'positive') base.splice(1, 0, '--ignored', '--exact', NAME);
  const commands = { 'audit-before': [selection.capture.compiler.path, '--audit-materials'],
    'audit-after': [selection.capture.compiler.path, '--audit-materials'],
    'python-bootstrap': ['/usr/bin/python3', '-I', '-S', '-B', '-c', BOOTSTRAP], test: base };
  const Cmd = commands[step.step];
  assert.deepEqual(step.request, { AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false,
    Privileged: false, User: UID, WorkingDir: '/tmp', Env: ENV, Cmd });
  assert.deepEqual(reader.take('POST', '/containers/' + phase.cid + '/exec', 201, step.request), { Id: step.execId });
  const route = '/exec/' + step.execId;
  assert.deepEqual(reader.take('GET', route + '/json', 200), step.initial);
  const wire = reader.take('POST', route + '/start', 200, { Detach: false, Tty: false }, 'wire');
  assert.deepEqual(wire, bytes(step.wireBase64, step.wireBytes, step.wireSha256, 139264));
  assert.deepEqual(reader.take('GET', route + '/json', 200), step.final);
  for (const state of [step.initial, step.final]) {
    assert.deepEqual([state.ID, state.ContainerID, state.Running, state.OpenStdin, state.OpenStdout, state.OpenStderr],
      [step.execId, phase.cid, false, false, true, true], 'same fixed original exec');
    const process = state.ProcessConfig;
    const allowed = ['entrypoint', 'arguments', 'privileged', 'tty', 'user', 'working_dir'];
    assert(Object.keys(process).every(key => allowed.includes(key)));
    assert.deepEqual([process.entrypoint, process.arguments, process.privileged, process.tty, process.user,
      Object.hasOwn(process, 'working_dir') ? process.working_dir : '/tmp'], [Cmd[0], Cmd.slice(1), false, false, UID, '/tmp']);
  }
  assert.equal(step.final.ExitCode, 0, 'successful completed fixed exec');
  verifyCommand(wire, phase.mode, step, selection);
}

export function verifyLifecyclePhases(pair, runtimeFiles = []) {
  assert(Array.isArray(runtimeFiles) && runtimeFiles.length <= 4096 && runtimeFiles.every(file =>
    typeof file.path === 'string' && file.path.startsWith('/') && file.path !== '/'), 'bounded selected runtime paths');
  exact(pair, ['format', ...FLAGS, 'baselineAuthority', 'thresholds', 'observationMode', 'selection', 'phases', 'completed', 'status'],
    'fixed lifecycle pair');
  assert.deepEqual([pair.format, pair.observationMode, pair.status, pair.completed, pair.baselineAuthority, pair.thresholds],
    ['zryna.private-lifecycle-pair.v1', 'private-native-observation', 'captured-lifecycle-pair', true, null, null]);
  for (const key of FLAGS) assert.equal(pair[key], false, 'original observation cannot confer authority');
  const selection = pair.selection;
  exact(selection, ['planSha256', 'image', 'capture', 'materials', 'nativeVmSha256'], 'selected lifecycle runtime');
  for (const value of [selection.planSha256, selection.nativeVmSha256, selection.image.layerSha256,
    selection.materials.manifestSha256, selection.capture.test.sha256, selection.capture.compiler.sha256]) assert.match(value, HEX);
  assert.match(selection.image.id, /^sha256:[a-f0-9]{64}$/u);
  assert.match(selection.capture.source.commit, OID); assert.match(selection.capture.source.tree, OID);
  const compiler = selection.capture.compiler.path;
  assert.match(compiler, /^\/(?:[a-zA-Z0-9_-]+\/)+capture\/target\/release\/zryna-playground-compiler$/u);
  assert.match(selection.capture.test.path, /^\/(?:[a-zA-Z0-9_-]+\/)+capture\/target\/release\/deps\/lifecycle-[a-f0-9]{16}$/u);
  assert.equal(selection.capture.test.path.split('/deps/')[0], compiler.slice(0, compiler.lastIndexOf('/')));
  assert.match(selection.materials.nonce, /^[a-f0-9]{32}$/u);
  assert.equal(selection.materials.name, 'zryna410-materials-compiler-' + selection.materials.nonce);
  assert.deepEqual([selection.materials.files, selection.materials.bytes], [10, 133968848]);
  assert(Array.isArray(pair.phases)); assert.deepEqual(pair.phases.map(x => x.mode), ['default', 'positive']);
  for (const key of ['cid', 'name', 'pid']) {
    const values = pair.phases.map(phase => key === 'pid' ? phase.originalInit.pid : phase[key]);
    assert.equal(new Set(values).size, 2, 'separate owned lifecycle parents');
  }
  const peer = pair.phases[0].requests[0].peer, execIds = new Set();
  assert(Number.isSafeInteger(peer.pid) && peer.pid > 0 && peer.uid === 0);
  assert.match(peer.ticks, /^[1-9]\d*$/u);
  assert.equal(peer.socket.uid, 0); assert.equal(peer.socket.mode & 0o170002, 0o140000);
  for (const phase of pair.phases) verifyPhase(phase, selection, peer, execIds, runtimeFiles);
  const identity = ({ info, version }) => [info.ID, info.CgroupDriver, info.DockerRootDir, version];
  for (const phase of pair.phases) for (const audit of [phase.before, phase.after, phase.cleanup.after])
    assert.deepEqual(identity(audit.engine), identity(pair.phases[0].before.engine), 'stable original Engine identity');
  return Object.freeze({ defaultIgnored: 1, positivePassed: 1 });
}

function verifyPhase(phase, selection, peer, execIds, runtimeFiles) {
  exact(phase, ['mode', 'name', 'deadline', 'createAttempted', 'requests', 'kernel', 'steps', 'completed',
    'configuration', 'before', 'cid', 'initial', 'originalInit', 'after', 'final', 'cleanup'], 'completed phase');
  assert.equal(phase.createAttempted, true); assert.equal(phase.completed, true);
  assert(Number.isFinite(phase.deadline) && phase.deadline > 0);
  assert.match(phase.cid, HEX); assert.match(phase.name, /^zryna418-lifecycle-[a-f0-9]{32}$/u);
  assert(Array.isArray(phase.steps)); assert.deepEqual(phase.steps.map(step => step.step), STEPS);
  const { counts, inspect } = verifyLifecycleSnapshots(phase, selection, runtimeFiles);
  const reader = requestReader(phase.requests, peer), container = '/containers/' + phase.cid + '/json';
  verifyAudit(reader, phase.before, selection);
  assert(!phase.before.listedContainers.some(x => x.Id === phase.cid));
  const created = reader.take('POST', '/containers/create?name=' + phase.name, 201, phase.configuration);
  assert.equal(created.Id, phase.cid); assert(created.Warnings === null || Array.isArray(created.Warnings) && !created.Warnings.length);
  assert.deepEqual(reader.take('GET', container, 200), phase.initial);
  inspect(phase.initial);
  const initial = phase.initial.State;
  assert.deepEqual([initial.Status, initial.Running, initial.Pid, initial.StartedAt, initial.FinishedAt],
    ['created', false, 0, '0001-01-01T00:00:00Z', '0001-01-01T00:00:00Z']);
  reader.take('POST', '/containers/' + phase.cid + '/start', 204);
  function running() {
    const count = counts.shift();
    for (let i = 0; i < count; i++) {
      const state = reader.take('GET', container, 200);
      inspect(state);
      assert.deepEqual([state.State.Running, state.State.Pid, state.State.StartedAt],
        [true, phase.originalInit.pid, phase.originalInit.startedAt], 'same running parent and birth');
    }
  }
  running();
  for (const step of phase.steps) {
    exact(step, ['step', 'before', 'request', 'execId', 'initial', 'wireBase64', 'wireBytes', 'wireSha256', 'capture',
      'final', 'after'], 'complete fixed step');
    running(); verifyStep(reader, phase, step, selection, execIds); running();
  }
  verifyAudit(reader, phase.after, selection, phase.cid);
  running(); reader.finished();
  assert.equal(counts.length, 0);
  const cleanup = requestReader(phase.cleanup.requests, peer);
  verifyLifecycleTeardown(phase, cleanup, inspect);
  verifyAudit(cleanup, phase.cleanup.after, selection);
  assert(!phase.cleanup.after.listedContainers.some(x => x.Id === phase.cid), 'removed parent absent from complete inventory');
  for (const key of ['image', 'volume', 'materialMetadata']) {
    assert.deepEqual(phase.before[key], phase.after[key], 'unchanged material boundary: ' + key);
    assert.deepEqual(phase.before[key], phase.cleanup.after[key], 'unchanged boundary after cleanup: ' + key);
  }
  cleanup.finished();
}
