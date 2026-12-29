import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readStableFile } from '../../scripts/m4/registry-files.mjs';
import { pinFile } from '../../scripts/stability-gates/release-build-input.mjs';
import { componentLimit } from './protocol.mjs';

const directory = fileURLToPath(new URL('./', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const entrypoint = 'examples/typed-web/kernel.zry';
const lock = JSON.parse(readFileSync(new URL('./ui-material.json', import.meta.url), 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bundleRoot = '.zryna/out/';
export const assetLimits = Object.freeze({
  'kernel-js.mjs': 16 * 1024, 'kernel-component.mjs': 16 * 1024,
  'kernel-component.d.mts': 8 * 1024, 'kernel.wasm': componentLimit, 'ui.mjs': 300 * 1024,
});

function local(executable, args) {
  const result = spawnSync(executable, args, {
    cwd: root, shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 256 * 1024, timeout: 60_000,
    env: { ...process.env, CARGO_NET_OFFLINE: 'true', GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.status !== 0) throw new Error('example build command failed\n' + (result.stderr || result.stdout));
  return result.stdout.trim();
}

function compile(compiler, stem, browser, built) {
  const target = browser ? 'component' : 'javascript';
  const profile = browser ? 'zryna-browser-component-v1' : 'zryna-m1-cli-v1';
  const base = bundleRoot + stem + '.build/';
  const manifestName = browser ? 'zryna-browser-manifest-v1.json' : 'zryna-manifest-v1.json';
  const args = ['build', entrypoint, '--target', target, '--name', stem, '--json'];
  if (browser) args.push('--profile', 'browser-component-v1');
  const result = JSON.parse(local(compiler, args));
  built.push(join(root, base));
  assert.equal(result.ok, true);
  assert.equal(result.manifest, base + manifestName);
  const manifest = JSON.parse(readStableFile(join(root, base, manifestName), 16 * 1024, 'compiler manifest'));
  assert.equal(manifest.profile, profile);
  assert.equal(manifest.command, 'build');
  assert.equal(manifest.entrypoint, entrypoint);
  assert.equal(manifest.stem, stem);
  assert.equal(manifest.source_sha256, sha(readStableFile(join(root, entrypoint), 8 * 1024)));
  assert.deepEqual(manifest.targets, [target]);
  const expected = browser ? [
    ['webassembly-component', '.wasm', 'kernel.wasm'],
    ['ecmascript-module', '.mjs', 'kernel-component.mjs'],
    ['typescript-declarations', '.d.mts', 'kernel-component.d.mts'],
  ] : [['ecmascript-module', '.mjs', 'kernel-js.mjs']];
  assert.equal(manifest.artifacts.length, expected.length);
  if (browser) {
    assert.equal(manifest.browser.world, 'zryna:capability-profiles/browser@0.1.0');
    assert.equal(manifest.browser.component_sha256, manifest.artifacts[0].sha256);
  }
  return Object.fromEntries(expected.map(([kind, suffix, name], index) => {
    const artifact = manifest.artifacts[index];
    const path = target + '/' + stem + suffix;
    assert.equal(artifact.target, target);
    assert.equal(artifact.kind, kind);
    assert.equal(artifact.path, path);
    const bytes = readStableFile(join(root, base, path), assetLimits[name], name);
    assert.equal(bytes.length, artifact.bytes);
    assert.equal(sha(bytes), artifact.sha256);
    return [name, bytes];
  }));
}

function materialFor(reactRoot) {
  const require = createRequire(join(reactRoot, 'package.json'));
  const reactDom = require.resolve('react-dom/client');
  const requireDom = createRequire(reactDom);
  const packageFor = { react: require, 'react-dom': require, scheduler: requireDom };
  const inputs = new Map();
  for (const [name, descriptor] of Object.entries(lock.packages)) {
    const metadata = realpathSync(packageFor[name].resolve(name + '/package.json'));
    const version = JSON.parse(readStableFile(metadata, 32 * 1024, name)).version;
    assert.equal(version, descriptor.version, name + ' must match the example lock');
    for (const [file, digest] of Object.entries(descriptor.files)) {
      const path = join(dirname(metadata), file);
      assert.equal(sha(readStableFile(path, 2 * 1024 * 1024, file)), digest, name + '/' + file);
      inputs.set(realpathSync(path), digest);
    }
  }
  return { inputs, aliases: { react: require.resolve('react'), 'react-dom/client': reactDom } };
}

function bundleUi(esbuild, reactRoot, output) {
  assert.equal(local(esbuild, ['--version']), lock.esbuild.version, 'exact esbuild version');
  const { inputs, aliases } = materialFor(reactRoot);
  for (const path of ['ui.mjs', 'engine.mjs', 'protocol.mjs']) {
    const file = realpathSync(join(directory, path));
    inputs.set(file, sha(readStableFile(file, 32 * 1024)));
  }
  const target = join(output, 'ui.mjs');
  const metadata = join(output, 'temporary-metafile.json');
  local(esbuild, [join(directory, 'ui.mjs'), '--bundle', '--platform=browser', '--format=esm',
    '--minify', '--legal-comments=eof', '--define:process.env.NODE_ENV="production"',
    ...Object.entries(aliases).map(([name, path]) => '--alias:' + name + '=' + path),
    '--outfile=' + target, '--metafile=' + metadata]);
  const report = JSON.parse(readStableFile(metadata, 64 * 1024, 'bundler input inventory'));
  rmSync(metadata);
  const actual = Object.keys(report.inputs).map(path => realpathSync(resolve(root, path)));
  assert.deepEqual(actual.slice().sort(), [...inputs.keys()].sort(), 'unexpected bundler input');
  assert(Object.values(report.outputs).every(file => file.imports.length === 0), 'UI imports must be bundled');
  for (const [file, digest] of inputs) assert.equal(sha(readStableFile(file, 2 * 1024 * 1024)), digest);
  return readStableFile(target, assetLimits['ui.mjs']);
}

export function prepareAssets({ compiler, esbuild, reactRoot, output }) {
  const compilerIdentity = pinFile(compiler, 256 * 1024 * 1024).sha256;
  const bundlerIdentity = pinFile(esbuild, 32 * 1024 * 1024).sha256;
  const stem = 'typed-web-' + randomBytes(8).toString('hex');
  const built = [];
  mkdirSync(output, { mode: 0o700 });
  try {
    const js = compile(compiler, stem + '-js', false, built);
    const wasm = compile(compiler, stem + '-wasm', true, built);
    for (const [file, bytes] of Object.entries({ ...js, ...wasm })) {
      writeFileSync(join(output, file), bytes, { flag: 'wx' });
    }
    const files = { ...js, ...wasm, 'ui.mjs': bundleUi(esbuild, reactRoot, output) };
    const assets = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name,
      { bytes: bytes.length, sha256: sha(bytes) }]));
    const manifest = { format: 'zryna.typed-web-assets.v1', compilerSha256: compilerIdentity,
      esbuildSha256: bundlerIdentity, node: process.version, assets };
    writeFileSync(join(output, 'assets.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    return manifest;
  } catch (error) {
    rmSync(output, { recursive: true });
    throw error;
  } finally {
    for (const folder of built) rmSync(folder, { recursive: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      compiler: { type: 'string' }, esbuild: { type: 'string' }, 'react-root': { type: 'string' }, output: { type: 'string' },
    } });
    const names = ['compiler', 'esbuild', 'react-root', 'output'];
    assert(names.every(name => values[name] && isAbsolute(values[name])),
      'arguments --compiler, --esbuild, --react-root and --output require absolute paths');
    const output = join(realpathSync(dirname(values.output)), basename(values.output));
    console.log(JSON.stringify(prepareAssets({
      compiler: realpathSync(values.compiler), esbuild: realpathSync(values.esbuild),
      reactRoot: realpathSync(values['react-root']), output,
    }), null, 2));
  } catch (error) {
    console.error('[typed web example] ' + error.message);
    process.exitCode = 1;
  }
}
