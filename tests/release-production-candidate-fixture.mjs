import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBounded, sha256 } from '../scripts/distribution-release/canonical.mjs';

export const LINUX = 'x86_64-unknown-linux-gnu';
export const WINDOWS = 'x86_64-pc-windows-msvc';

export function writeCandidateBuild(root, replica, { target, archive, source, intendedRelease, recipe }) {
  mkdirSync(root);
  const base = `zryna-0.2.3-${target}`;
  const files = {
    archive: `${base}.${target === WINDOWS ? 'zip' : 'tar.gz'}`,
    buildReceipt: `${base}.build-receipt.json`,
    sbom: `${base}.spdx.json`,
  };
  const bytes = {
    archive, buildReceipt: Buffer.from('{}'),
    sbom: Buffer.from('{"spdxVersion":"SPDX-2.3"}'),
  };
  const artifacts = Object.fromEntries(Object.entries(files).map(([key, path]) => [key, {
    path, size: bytes[key].length, sha256: sha256(bytes[key]),
  }]));
  const value = {
    format: 'zryna.production-candidate-build-result.v1', status: 'production-candidate',
    productionAdmission: 'forbidden', version: '0.2.3', target, replica,
    observedSource: source, intendedRelease, recipe, artifacts,
  };
  for (const [key, path] of Object.entries(files)) writeFileSync(join(root, path), bytes[key]);
  writeFileSync(join(root, 'production-candidate-build-result.json'),
    `${canonicalBounded(value)}\n`);
}

export function installedCandidate(target) {
  const windows = target === WINDOWS;
  const cli = windows ? 'bin/zryna.exe' : 'bin/zryna';
  const runtime = windows ? 'runtime/node/node.exe' : 'runtime/node/bin/node';
  const provider = 'lib/zryna/bootstrap/worker.mjs';
  const files = [
    { path: 'VERSION', mode: 0o644, data: Buffer.from('0.2.3\n') },
    { path: cli, mode: 0o755, data: Buffer.from('cli') },
    { path: runtime, mode: 0o755, data: Buffer.from('runtime') },
    { path: provider, mode: 0o644, data: Buffer.from('provider') },
    { path: 'metadata/distribution.json', mode: 0o644, data: Buffer.from('{}\n') },
  ];
  const distribution = { files: [
    { path: provider, role: 'provider' },
    { path: runtime, role: 'runtime' },
  ] };
  const nativeOperations = [];
  const spawn = (executable, args, options) => {
    const operation = args[0];
    const targetName = args.includes('--target') ? args[args.indexOf('--target') + 1] : undefined;
    if (targetName === 'native') nativeOperations.push(operation);
    const error = executable.includes('tampered-') ? 'ZRYNA-C4220'
      : windows && targetName === 'native' ? 'ZRYNA-N4002' : null;
    if (error) {
      return { status: 2, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.from(`error[${error}]\n`) };
    }
    const project = join(options.cwd, 'hello');
    if (operation === 'new') {
      mkdirSync(join(project, 'src'), { recursive: true });
      writeFileSync(join(project, 'zryna.package.json'), '{}\n');
      writeFileSync(join(project, 'zryna.lock.json'), '{}\n');
      writeFileSync(join(project, 'src', 'main.zry'), 'export function main(): i32 { return 42; }\n');
    } else if (['build', 'run'].includes(operation)) {
      const name = args[args.indexOf('--name') + 1];
      const bundle = join(project, '.zryna', 'out', `${name}.${operation}`);
      mkdirSync(bundle, { recursive: true });
      writeFileSync(join(bundle, 'zryna-manifest-v1.json'), '{}\n');
    }
    const stdout = operation === '--version' ? 'zryna 0.2.3\n'
      : operation === 'run' ? `${targetName}: i32 42\n` : '';
    return { status: 0, signal: null, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) };
  };
  return { files, distribution, spawn, nativeOperations };
}
