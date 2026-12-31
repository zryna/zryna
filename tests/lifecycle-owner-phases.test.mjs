import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyLifecyclePhases } from '../scripts/stability-gates/lifecycle-owner-phases.mjs';
import { fixture } from './lifecycle-owner-phases-fixture.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');

function changeResponse(record, data) {
  record.rawBase64 = data.toString('base64');
  record.rawBytes = data.length;
  record.rawSha256 = hash(data);
}

function changeTestOutput(phase, text) {
  const step = phase.steps[2], body = Buffer.from(text), header = Buffer.alloc(8);
  header[0] = 1; header.writeUInt32BE(body.length, 4);
  const wire = Buffer.concat([header, body]);
  step.capture.stdout = { bytes: body.length, base64: body.toString('base64'), sha256: hash(body) };
  step.wireBase64 = wire.toString('base64');
  step.wireBytes = wire.length;
  step.wireSha256 = hash(wire);
  changeResponse(phase.requests.find(x => x.path === '/exec/' + step.execId + '/start'), wire);
}

test('replays both complete original phases and only returns frozen accounting', () => {
  const result = verifyLifecyclePhases(fixture());
  assert.deepEqual(result, { defaultIgnored: 1, positivePassed: 1 });
  assert(Object.isFrozen(result));
});

test('rejects a rebuilt transcript that passed a different Linux test', () => {
  const pair = fixture(), phase = pair.phases[1];
  const reason = Buffer.from(phase.steps[2].capture.stdout.base64, 'base64').toString();
  changeTestOutput(phase, reason.replace(/authenticated_large_provider_[a-z_]+/u, 'different_test'));
  assert.throws(() => verifyLifecyclePhases(pair));
});

test('rejects an ignored row with a different reason even with valid wire and footer', () => {
  const pair = fixture(), phase = pair.phases[0];
  const reason = Buffer.from(phase.steps[2].capture.stdout.base64, 'base64').toString();
  changeTestOutput(phase, reason.replace('owned native parent envelope', 'missing install'));
  assert.throws(() => verifyLifecyclePhases(pair));
});

test('rejects a positive process failure even when the Engine body agrees', () => {
  const pair = fixture(), phase = pair.phases[1], step = phase.steps[2];
  step.final.ExitCode = 101;
  const path = '/exec/' + step.execId + '/json';
  changeResponse(phase.requests.findLast(x => x.path === path), Buffer.from(JSON.stringify(step.final)));
  assert.throws(() => verifyLifecyclePhases(pair), /successful completed fixed exec/);
});

function changeSnapshots(phase, change) {
  for (const snapshot of [...phase.kernel, phase.originalInit, phase.final, ...phase.steps.flatMap(step => [step.before, step.after])]) {
    change(snapshot);
  }
}

function changePrivateMounts(snapshot, change) {
  for (const row of snapshot.reads.filter(row => row.path === '/proc/' + snapshot.pid + '/mountinfo')) {
    row.raw = change(row.raw);
  }
}

function addCoveringMount(snapshot, target) {
  const row = { id: 101, parentId: snapshot.mounts['/'].id, device: '0:123', root: '/', options: ['ro'],
    filesystem: 'tmpfs', source: 'tmpfs', superOptions: ['ro'] };
  snapshot.mounts[target] = row;
  changePrivateMounts(snapshot, raw => raw + row.id + ' ' + row.parentId + ' 0:123 / ' + target + ' ro - tmpfs tmpfs ro\n');
}

test('rejects a covering mount over a path in the authenticated runtime file inventory', () => {
  const pair = fixture();
  changeSnapshots(pair.phases[0], snapshot => addCoveringMount(snapshot, '/trusted-runtime'));
  assert.throws(() => verifyLifecyclePhases(pair, [{ path: '/trusted-runtime/lib/python-extension.so' }]), /no protected path shadowing/);
});

for (const [name, change] of [
  ['candidate approval flag', pair => { pair.proofQualified = true; }],
  ['missing phase', pair => { pair.phases.pop(); }],
  ['duplicate parent', pair => { pair.phases[1].cid = pair.phases[0].cid; }],
  ['wrong executable', pair => { pair.phases[1].steps[2].request.Cmd[0] = '/lifecycle/other'; }],
  ['nonzero supervisor capability', pair => { pair.phases[0].configuration.HostConfig.CapDrop.length = 0; }],
  ['missing checked runtime audit', pair => { pair.phases[1].steps[3].capture.stdout = null; }],
  ['successful but missing ordered cleanup request', pair => { pair.phases[1].cleanup.requests.splice(1, 1); }],
  ['force deletion in place of ordinary deletion', pair => {
    const request = pair.phases[0].cleanup.requests.find(x => x.method === 'DELETE');
    request.path = request.path.replace('force=0', 'force=1');
  }],
  ['original init remains after removal', pair => { pair.phases[1].cleanup.kernel.originalInitAbsent = false; }],
  ['cgroup declared empty without observations', pair => { pair.phases[1].cleanup.kernel.cgroup = 'empty'; }],
  ['skipped original kernel snapshot', pair => { pair.phases[0].kernel.splice(1, 1); }],
  ['missing raw kernel mount identity', pair => {
    const phase = pair.phases[1];
    for (const snapshot of [phase.final, phase.kernel.at(-1)]) {
      snapshot.reads = snapshot.reads.filter(row => row.path !== '/proc/self/mountinfo');
    }
  }],
  ['covering library mount present in original kernel and projection', pair => {
    changeSnapshots(pair.phases[0], snapshot => addCoveringMount(snapshot, '/lib'));
  }],
  ['material volume name unchanged while the kernel material root points elsewhere', pair => {
    changeSnapshots(pair.phases[1], snapshot => {
      const original = snapshot.mounts['/materials'].root;
      snapshot.mounts['/materials'].root = '/other';
      changePrivateMounts(snapshot, raw => raw.replace(original + ' /materials', '/other /materials'));
    });
  }],
  ['kernel re-exposes the Docker hostname file without its null mask', pair => {
    changeSnapshots(pair.phases[0], snapshot => {
      const target = '/etc/hostname', { id, stack, nativeBacking } = snapshot.mounts[target];
      snapshot.mounts[target] = { ...stack.base, nativeBacking };
      changePrivateMounts(snapshot, raw => raw.split('\n').filter(row => !row.startsWith(id + ' ')).join('\n'));
    });
  }],
  ['non-loopback interface in every recorded snapshot', pair => {
    changeSnapshots(pair.phases[0], snapshot => { snapshot.network.interfaces = snapshot.network.interfaces.replace('lo:', 'eth0:'); });
  }],
  ['external IPv4 route in every recorded snapshot', pair => {
    changeSnapshots(pair.phases[0], snapshot => { snapshot.network.ipv4Routes += 'eth0 00000000\n'; });
  }],
  ['hash-only cgroup context and mismatching raw CPU set', pair => {
    changeSnapshots(pair.phases[0], snapshot => {
      snapshot.group = { context: { sha256: pair.selection.nativeVmSha256 } };
      snapshot.reads.find(row => row.path === snapshot.cgroupPath + '/cpuset.cpus.effective').raw = '4095\n';
    });
  }],
  ['original and projected CPU set agree on the wrong CPUs', pair => {
    changeSnapshots(pair.phases[0], snapshot => {
      snapshot.group.ancestors[0].files['cpuset.cpus.effective'].raw = '4095\n';
      snapshot.reads.find(row => row.path === snapshot.cgroupPath + '/cpuset.cpus.effective').raw = '4095\n';
    });
  }],
  ['selected ancestor CPU bandwidth no longer admits two CPUs', pair => {
    changeSnapshots(pair.phases[0], snapshot => {
      snapshot.group.ancestors[1].files['cpu.max'].raw = '100000 100000\n';
      snapshot.reads.find(row => row.path === '/sys/fs/cgroup/system.slice/cpu.max').raw = '100000 100000\n';
    });
  }],
  ['native process epoch missing from every snapshot', pair => {
    changeSnapshots(pair.phases[0], snapshot => { delete snapshot.group.context.pid1Ticks; });
  }],
  ['claimed original epoch contradicts retained process stat', pair => {
    changeSnapshots(pair.phases[0], snapshot => {
      snapshot.reads.find(row => row.path === '/proc/' + snapshot.pid + '/stat').raw =
        snapshot.reads.find(row => row.path === '/proc/' + snapshot.pid + '/stat').raw.replace(' 100\n', ' 101\n');
    });
  }],
  ['original census observes a zombie child despite the summary', pair => {
    changeSnapshots(pair.phases[1], snapshot => {
      const original = snapshot.reads.find(row => row.path === '/proc/1/stat');
      original.path = '/proc/301/stat';
      original.raw = '301 (zombie) Z ' + snapshot.pid + ' 0'.repeat(17) + ' 123\n';
    });
  }],
  ['removed cgroups claim populated tasks and threads', pair => {
    for (const phase of pair.phases) phase.cleanup.kernel.cgroupRaw = {
      'cgroup.events': 'populated 1\nfrozen 0\n', 'cgroup.procs': '1\n', 'cgroup.threads': '1\n', 'pids.current': '1\n',
    };
  }],
  ['removed cgroup retains a contradictory population observation', pair => {
    pair.phases[0].cleanup.kernel.cgroupRaw = { 'cgroup.events': 'populated 1\nfrozen 0\n' };
  }],
  ['root peer changes during removal', pair => { pair.phases[0].cleanup.requests[2].peer.ticks = '91'; }],
]) {
  test('rejects ' + name, () => {
    const pair = fixture();
    change(pair);
    assert.throws(() => verifyLifecyclePhases(pair));
  });
}
