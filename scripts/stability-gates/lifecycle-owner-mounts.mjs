import assert from 'node:assert/strict';

const FILES = ['hostname', 'hosts', 'resolv.conf'];

export function mountRows(raw) {
  assert(typeof raw === 'string' && raw.length > 0 && raw.length <= 262144);
  const rows = raw.trimEnd().split('\n');
  assert(rows.length <= 512);
  return rows.map(line => {
    const parts = line.split(' - ');
    assert.equal(parts.length, 2, 'raw mountinfo separator');
    const left = parts[0].split(' '), right = parts[1].split(' ');
    assert(left.length >= 6 && right.length === 3 && /^[1-9]\d{0,9}$/u.test(left[0]) &&
      /^(?:0|[1-9]\d{0,9})$/u.test(left[1]) && /^\d+:\d+$/u.test(left[2]));
    assert(left[4].startsWith('/') && !left[4].includes('\\') && !left[4].includes('//') &&
      (left[4] === '/' || !left[4].endsWith('/')) && left[4].split('/').every(part => !['.', '..'].includes(part)));
    assert(Number(left[0]) <= 4294967295 && Number(left[1]) <= 4294967295 && left[0] !== left[1]);
    return { id: Number(left[0]), parentId: Number(left[1]), device: left[2], root: left[3], target: left[4],
      options: left[5].split(','), filesystem: right[0], source: right[1], superOptions: right[2].split(',') };
  });
}

function one(rows, label) {
  assert.equal(rows.length, 1, label);
  return rows[0];
}

function actualTree(rows, expected, files) {
  const objects = new Map(rows.map(row => [row.id, row]));
  assert.equal(objects.size, rows.length, 'unique original mount IDs');
  const stacks = Map.groupBy(rows, row => row.target), effective = new Map();
  assert.deepEqual([...stacks.keys()].sort(), Object.keys(expected).sort(), 'complete effective mount projection');
  const procFlags = ['nosuid', 'nodev', 'noexec'];
  const project = ({ target, ...row }) => row;
  for (const [target, entries] of stacks) {
    if (entries.length === 1) {
      assert(!files.includes(target), 'Docker host file must be masked by the original /dev/null bind');
      assert.deepEqual(expected[target], project(entries[0]));
      effective.set(target, entries[0]);
      continue;
    }
    assert(entries.length === 2 && (target === '/proc' || files.includes(target)), 'only original proc and null-mask stacks');
    const top = one(entries.filter(row => entries.some(base => row.parentId === base.id)), 'unique effective stack top');
    const base = entries.find(row => row !== top);
    const stack = { base: project(base), effectiveId: top.id };
    if (target === '/proc') {
      assert.deepEqual([base.root, top.root, base.device, base.filesystem, top.filesystem, base.source, top.source],
        ['/', '/', top.device, 'proc', 'proc', 'proc', 'proc']);
      assert(['rw', ...procFlags].every(flag => base.options.includes(flag)) && !base.options.includes('ro'));
      assert.deepEqual(base.superOptions, top.superOptions);
    } else {
      const dev = one(stacks.get('/dev'), 'sole original /dev tmpfs');
      assert(dev.root === '/' && dev.filesystem === 'tmpfs' && dev.source === 'tmpfs');
      assert(base.options.includes('ro') && !base.options.includes('rw'));
      assert.deepEqual([top.root, top.filesystem, top.source, top.device, top.superOptions],
        ['/null', 'tmpfs', 'tmpfs', dev.device, dev.superOptions], 'effective native null mask');
      assert(['rw', 'nosuid', 'noexec'].every(flag => top.options.includes(flag)) && !top.options.includes('ro'));
    }
    assert.deepEqual(expected[target], { ...project(top), stack,
      ...(files.includes(target) ? { nativeBacking: expected[target].nativeBacking } : {}) }, 'original effective stack projection');
    effective.set(target, top);
  }
  const root = one(stacks.get('/'), 'sole private root mount');
  assert(!objects.has(root.parentId), 'original root parent is outside the private namespace');
  const proc = effective.get('/proc');
  assert(proc.root === '/' && proc.filesystem === 'proc' && proc.source === 'proc' && procFlags.every(flag => proc.options.includes(flag)));
  for (const row of rows) {
    if (row === root) continue;
    const parent = objects.get(row.parentId);
    assert(parent && (row.target === parent.target || row.target.startsWith(parent.target.replace(/\/$/u, '') + '/')),
      'original mount parent is an actual path ancestor');
    if (row.target !== parent.target) assert.equal(parent, effective.get(parent.target), 'no child hidden below a covered mount');
  }
}

export function verifyMounts(snapshot, hostRows, privateRows, selection, scratch, runtimeFiles) {
  const host = one(hostRows.filter(x => x.target === '/'), 'original native root mount');
  assert(host.root === '/' && host.filesystem === 'ext4' && host.options.includes('rw') && !host.options.includes('ro'));
  assert(host.source === '/dev/root' || host.source === '/dev/mapper/cow-root' && host.device === '252:0');
  const hostProc = one(hostRows.filter(x => x.target === '/proc'), 'one complete visible native proc mount');
  assert(hostProc.root === '/' && hostProc.source === 'proc' && hostProc.filesystem === 'proc' &&
    [...hostProc.options, ...hostProc.superOptions].every(flag => !flag.startsWith('hidepid') || flag === 'hidepid=0'));
  actualTree(privateRows, snapshot.mounts, FILES.map(file => '/etc/' + file));
  const prefix = '/var/lib/docker/containers/' + snapshot.cid + '/';
  const expectedPaths = ['/', '/var', '/var/lib', '/var/lib/docker', '/var/lib/docker/containers', prefix.slice(0, -1),
    ...FILES.map(name => prefix + name)].sort();
  assert(!hostRows.some(x => x.target !== '/' && FILES.some(name =>
    prefix + name === x.target || (prefix + name).startsWith(x.target + '/'))), 'no covering host backing mount');
  for (const file of FILES) {
    const target = '/etc/' + file, selected = snapshot.mounts[target];
    const row = one(privateRows.filter(x => x.target === target && x.root === prefix + file), 'original Docker file mount');
    assert.deepEqual([row.device, row.filesystem, row.source], [host.device, host.filesystem, host.source]);
    const backing = selected.nativeBacking;
    for (const source of [backing, selected.stack.base])
      assert.deepEqual([source.filesystem, source.source], [host.filesystem, host.source]);
    assert.equal(backing.hostRootDevice, host.device);
    assert.deepEqual(backing.metadata.map(x => x.path).sort(), expectedPaths, 'complete native backing paths');
    for (const entry of backing.metadata) {
      assert(['st_ctime_ns', 'st_mtime_ns'].every(key => /^[1-9]\d*$/u.test(entry[key])), 'original native backing time');
      const dev = BigInt(entry.st_dev), mode = Number(entry.st_mode);
      const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
      const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
      assert(declFileType(entry, mode, prefix) && major + ':' + minor === host.device,
        'stable root-owned native backing metadata');
    }
  }
  for (const target of ['/', '/materials', '/proc', '/sys', '/sys/fs/cgroup']) {
    assert(snapshot.mounts[target].options.includes('ro') && !snapshot.mounts[target].options.includes('rw'));
  }
  assert.deepEqual([snapshot.mounts['/sys/fs/cgroup'].root, snapshot.mounts['/sys/fs/cgroup'].filesystem],
    [snapshot.membership.slice(3, -1), 'cgroup2']);
  const material = snapshot.mounts['/materials'];
  assert.deepEqual([material.root, material.device, material.filesystem, material.source],
    ['/var/lib/docker/volumes/' + selection.materials.name + '/_data', host.device, host.filesystem, host.source],
    'observed read-only mount is the independently selected material volume');
  for (const [path, [size]] of Object.entries(scratch)) {
    const row = snapshot.mounts[path], opts = ['rw', 'nosuid', 'noexec', ...(path === '/dev' ? [] : ['nodev'])];
    assert(row.filesystem === 'tmpfs' && opts.every(x => row.options.includes(x)) && !row.options.includes('ro'));
    assert(row.superOptions.includes('size=' + size) || row.superOptions.includes('size=' + size / 1024 + 'k'));
  }
  const unshadowed = ['/lifecycle', '/usr/bin/python3', '/resources', '/lib', '/lib64', '/opt', '/app', '/supervisor',
    '/ui-supervisor', selection.capture.compiler.path, ...runtimeFiles.map(file => file.path)];
  assert(!privateRows.some(x => x.target !== '/' && unshadowed.some(path =>
    x.target === path || path.startsWith(x.target + '/') || x.target.startsWith(path + '/')) ||
    ['/tmp', '/input', '/output', '/materials'].some(path => x.target.startsWith(path + '/'))), 'no protected path shadowing');
}

function declFileType(entry, mode, prefix) {
  const file = FILES.some(name => entry.path === prefix + name);
  return entry.st_uid === '0' && /^[1-9]\d*$/u.test(entry.st_ino) && Number.isSafeInteger(mode) && !(mode & 0o022) &&
    (mode & 0o170000) === (file ? 0o100000 : 0o040000) && (!file || entry.st_nlink === '1');
}
