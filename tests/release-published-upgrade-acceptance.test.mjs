import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { sha256 } from '../scripts/distribution-release/canonical.mjs';
import { acceptPublishedUpgrade } from '../scripts/distribution-release/run-published-upgrade-acceptance.mjs';

const TARGET = 'x86_64-pc-windows-msvc';

function release(root, version, commit, channel, name) {
  const directory = join(root, `release-${version}`);
  mkdirSync(directory);
  const archiveName = `zryna-${version}-${TARGET}.zip`;
  const archive = Buffer.from(`archive ${version}`);
  writeFileSync(join(directory, archiveName), archive);
  const envelope = {
    version, tag: `v${version}`, channel, assetAllowlist: [archiveName],
    source: { repository: 'https://github.com/zryna/zryna', ref: `refs/tags/v${version}`,
      commit, tree: version === '0.2.1' ? 'b'.repeat(40) : 'd'.repeat(40),
      sourceDateEpoch: 1_789_081_200 },
    recipe: { format: 'zryna.distribution-recipe.v1', sha256: 'e'.repeat(64) },
    subjects: [{ target: TARGET, archive: { path: archiveName, size: archive.length,
      sha256: sha256(archive) }, platformBaseline: { os: 'windows', product: 'windows-server',
      version: '2022', architecture: 'x86_64', runtime: 'operating-system-ucrt' } }],
  };
  const statePath = join(root, `state-${version}.json`);
  const state = {
    immutable: true, tag_name: `v${version}`, name, draft: false, prerelease: true,
    html_url: `https://github.com/zryna/zryna/releases/tag/v${version}`,
    published_at: '2026-09-14T00:00:00Z',
    assets: [{ name: archiveName, state: 'uploaded', size: archive.length,
      browser_download_url: `https://github.com/zryna/zryna/releases/download/v${version}/${archiveName}` }],
  };
  writeFileSync(statePath, JSON.stringify(state));
  const files = [
    { path: 'VERSION', mode: 0o644, data: Buffer.from(`${version}\n`) },
    { path: 'bin/zryna.exe', mode: 0o755, data: Buffer.from(`cli ${version}`) },
    { path: 'runtime/node/node.exe', mode: 0o755, data: Buffer.from(`runtime ${version}`) },
    { path: 'lib/zryna/bootstrap/worker.mjs', mode: 0o644,
      data: Buffer.from(`provider ${version}`) },
    { path: 'metadata/distribution.json', mode: 0o644, data: Buffer.from('{}\n') },
  ];
  return { archive, directory, envelope, files, statePath };
}

function fixture(t, previousVersion = '0.2.1') {
  const root = resolve(mkdtempSync(join(tmpdir(), 'zryna-published-upgrade-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outputRoot = join(root, 'output');
  const workRoot = join(root, 'work');
  mkdirSync(outputRoot);
  mkdirSync(workRoot);
  const predecessors = {
    '0.2.1': ['841c8aee901782c9f7bf442bfe8eb2fe6b7f6446', 'beta', 'Zryna 0.2.1 beta'],
    '0.2.2': ['c33d76615cafbd4b92e5321c85815bbc3ea4d375', 'developer-preview',
      'Zryna 0.2.2 Developer Preview'],
  };
  const previous = release(root, previousVersion, ...predecessors[previousVersion]);
  const current = release(root, '0.2.3', 'c'.repeat(40), 'developer-preview',
    'Zryna 0.2.3 Developer Preview');
  return { current, outputRoot, previous, workRoot };
}

function mockSpawn(executable, args, options) {
  const operation = args[0];
  const target = args.includes('--target') ? args[args.indexOf('--target') + 1] : undefined;
  const version = readFileSync(join(executable, '..', '..', 'VERSION'), 'utf8').trim();
  const project = join(options.cwd, 'hello');
  assert.equal(existsSync(join(project, 'user-notes.txt')), false,
    'upgrade proof must not weaken the authenticated project inventory');
  if (operation === 'new') {
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, 'zryna.package.json'), '{}\n');
    writeFileSync(join(project, 'zryna.lock.json'), '{}\n');
    writeFileSync(join(project, 'src', 'main.zry'),
      'export function main(): i32 { return 42; }\n');
  } else if (operation === 'build' || operation === 'run') {
    const stem = args[args.indexOf('--name') + 1];
    const bundle = join(project, '.zryna', 'out', `${stem}.${operation}`);
    const javascript = target === 'javascript';
    const filename = `${stem}.${javascript ? 'mjs' : 'wasm'}`;
    const payload = javascript ? Buffer.from('export function main() { return 42; }\n')
      : Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
    const run = operation === 'run';
    const manifest = {
      version: 1, profile: 'zryna-m1-cli-v1', command: operation, entrypoint: 'src/main.zry',
      source_sha256: sha256(readFileSync(join(project, 'src', 'main.zry'))), stem, targets: [target],
      artifacts: [{
        target, kind: javascript ? 'ecmascript-module' : 'core-webassembly-module',
        path: `${target}/${filename}`, bytes: payload.length, sha256: sha256(payload),
      }],
      invocation: run ? { export: 'main', arguments: [] } : null,
      results: run ? [{ target, outcome: { kind: 'returned', type: 'i32', value: 42 } }] : [],
      diagnostics: [],
    };
    mkdirSync(join(bundle, target), { recursive: true });
    writeFileSync(join(bundle, target, filename), payload, { flag: 'wx' });
    writeFileSync(join(bundle, 'zryna-manifest-v1.json'), `${JSON.stringify(manifest, null, 2)}\n`,
      { flag: 'wx' });
  }
  const stdout = operation === '--version' ? `zryna ${version}\n`
    : operation === 'run' ? `${target}: i32 42\n` : '';
  return { status: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
}

function acceptFixture(f, previousVersion, spawn = mockSpawn) {
  const envelopes = new Map([
    [f.previous.directory, f.previous.envelope], [f.current.directory, f.current.envelope],
  ]);
  const files = new Map([[previousVersion, f.previous.files], ['0.2.3', f.current.files]]);
  return acceptPublishedUpgrade({
    currentDirectory: f.current.directory, currentStatePath: f.current.statePath,
    outputRoot: f.outputRoot, previousDirectory: f.previous.directory,
    previousStatePath: f.previous.statePath, workRoot: f.workRoot, target: TARGET,
    previousVersion,
    requireCleanHostImpl: (target) => assert.equal(target, TARGET), spawn,
    verifySignedReleaseImpl: async ({ directory }) => envelopes.get(directory),
    verifyArchiveImpl: async (archive, descriptor) => ({
      archiveSha256: sha256(archive), files: files.get(descriptor.version),
    }),
  });
}

function replaceByte(path) {
  const bytes = readFileSync(path);
  bytes[0] ^= 1;
  writeFileSync(path, bytes);
}

function changeCase(path) {
  renameSync(path, `${path}.tmp`);
  renameSync(`${path}.tmp`, join(dirname(path), basename(path).toUpperCase()));
}

const JAVASCRIPT_BUILD = 'javascript-before-build.build/javascript/javascript-before-build.mjs';
const WEBASSEMBLY_BUILD = 'webassembly-before-build.build/webassembly/webassembly-before-build.wasm';
const WEBASSEMBLY_RUN = 'webassembly-before-run.run/webassembly/webassembly-before-run.wasm';
const JAVASCRIPT_RUN_MANIFEST = 'javascript-before-run.run/zryna-manifest-v1.json';
const RETAINED_CHANGES = [
  ['same-length JavaScript BUILD payload change', JAVASCRIPT_BUILD, replaceByte],
  ['same-length WebAssembly RUN payload change', WEBASSEMBLY_RUN, replaceByte],
  ['renamed JavaScript RUN bundle', 'javascript-before-run.run', changeCase],
  ['missing WebAssembly BUILD payload', WEBASSEMBLY_BUILD, unlinkSync],
  ['unexpected file in a retained RUN bundle', 'javascript-before-run.run/extra.txt',
    (path) => writeFileSync(path, 'unexpected\n', { flag: 'wx' })],
  ['directory in place of a retained payload', WEBASSEMBLY_RUN, (path) => {
    unlinkSync(path);
    mkdirSync(path);
  }],
  ['changed JavaScript RUN manifest', JAVASCRIPT_RUN_MANIFEST, (path) => {
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.results[0].outcome.value = 43;
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  }],
];

for (const previousVersion of ['0.2.1', '0.2.2']) {
  test(`proves an exact immutable v${previousVersion} to v0.2.3 upgrade and owned removal`, async (t) => {
    const f = fixture(t, previousVersion);
    const receipt = await acceptFixture(f, previousVersion);
    assert.deepEqual(receipt.transition,
      { current: previousVersion, candidate: '0.2.3', operation: 'upgrade' });
    assert.equal(receipt.previous.sourceCommit, f.previous.envelope.source.commit);
    assert.equal(receipt.current.sourceCommit, 'c'.repeat(40));
    assert.equal(receipt.checks.downgradeRejectedBeforeMutation, true);
    assert.equal(receipt.checks.projectFilesRetained, true);
    assert.equal(receipt.checks.unrelatedFilesRetained, true);
    assert.deepEqual(JSON.parse(readFileSync(
      join(f.outputRoot, 'published-upgrade-acceptance.json'), 'utf8')), receipt);
  });

  const cases = [
    ...RETAINED_CHANGES.map(([label, path, change]) => [label, `.zryna/out/${path}`, change]),
    ...['.', 'src', 'src/main.zry', 'zryna.package.json', 'zryna.lock.json', '.zryna', '.zryna/out']
      .map((path) => [`case change to ${path === '.' ? 'hello' : path}`, path, changeCase]),
    ['changed project lock', 'zryna.lock.json', (path) => writeFileSync(path, '{"changed":true}\n')],
  ];
  for (const [label, path, change] of cases) {
    test(`v${previousVersion} upgrade rejects ${label} without saving a receipt`, async (t) => {
      const f = fixture(t, previousVersion);
      let changed = false;
      const spawn = (executable, args, options) => {
        const result = mockSpawn(executable, args, options);
        if (args[0] === 'run' && args.includes('webassembly-after-run')) {
          change(join(options.cwd, 'hello', path));
          changed = true;
        }
        return result;
      };
      await assert.rejects(() => acceptFixture(f, previousVersion, spawn), /R423-PUBLISHED-UPGRADE:.*retained project/u);
      assert.equal(changed, true);
      assert.equal(existsSync(join(f.outputRoot, 'published-upgrade-acceptance.json')), false);
    });
  }
}

test('rejects a relabeled previous release before archive execution', async (t) => {
  const f = fixture(t);
  f.previous.envelope.channel = 'developer-preview';
  let reachedArchive = false;
  await assert.rejects(() => acceptPublishedUpgrade({
    currentDirectory: f.current.directory, currentStatePath: f.current.statePath,
    outputRoot: f.outputRoot, previousDirectory: f.previous.directory,
    previousStatePath: f.previous.statePath, workRoot: f.workRoot, target: TARGET,
    previousVersion: '0.2.1',
    requireCleanHostImpl: () => {}, verifySignedReleaseImpl: async ({ directory }) =>
      directory === f.previous.directory ? f.previous.envelope : f.current.envelope,
    verifyArchiveImpl: async () => { reachedArchive = true; },
  }), /v0\.2\.1 signed identity differs/);
  assert.equal(reachedArchive, false);
});

test('rejects an unreviewed predecessor before release verification', async (t) => {
  const f = fixture(t);
  let reachedVerification = false;
  await assert.rejects(() => acceptPublishedUpgrade({
    currentDirectory: f.current.directory, currentStatePath: f.current.statePath,
    outputRoot: f.outputRoot, previousDirectory: f.previous.directory,
    previousStatePath: f.previous.statePath, previousVersion: '0.2.0',
    workRoot: f.workRoot, target: TARGET, requireCleanHostImpl: () => {},
    verifySignedReleaseImpl: async () => { reachedVerification = true; },
  }), /distinct absolute release, state, output, and work paths are required/);
  assert.equal(reachedVerification, false);
});
