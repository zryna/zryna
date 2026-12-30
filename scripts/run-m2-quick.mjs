import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const workspaceRoot = resolve(dirname(scriptPath), '..');
const expectedCommandsSha256 = '50df114b0fcab30da713db615ee075fa52ed935a260517fdad546910a75cdfad';
const maximumOutputBytes = 8 * 1024 * 1024;

function command(id, executable, args) {
  return Object.freeze({ id, executable, args: Object.freeze(args), timeout: 5 * 60_000 });
}

const closure = ['test', '--locked', '-p', 'zryna-driver', '--lib', 'module_closure', '--'];
const resourceNames = ['aggregate_bytes', 'binding_edge_count', 'file_count', 'source_file_bytes']
  .map(limit => `module_closure::native_sources::tests::resources::native_snapshot_exact_${limit}_and_first_extra_are_enforced`);

export const M2_QUICK_COMMANDS = Object.freeze([
  command('portable-contracts', 'node', [
    '--test', 'tests/m2-conformance.test.mjs', 'tests/m2-manifest-contract.test.mjs',
  ]),
  command('adapter-boundaries', 'node', [
    '--test', 'adapters/typescript-6/test/worker-v3.test.mjs',
  ]),
  command('public-control-flow-profile', 'cargo', [
    'test', '--locked', '-p', 'zryna', '--test', 'cli', 'control_flow_', '--', '--nocapture',
  ]),
  command('driver-pipeline', 'cargo', [
    'test', '--locked', '-p', 'zryna-driver', '--lib', 'pipeline::tests::',
  ]),
  command('javascript-backend', 'cargo', [
    'test', '--locked', '-p', 'zryna-backend-javascript',
  ]),
  command('webassembly-backend', 'cargo', [
    'test', '--locked', '-p', 'zryna-backend-webassembly',
  ]),
  command('native-backend', 'cargo', [
    'test', '--locked', '-p', 'zryna-backend-native',
  ]),
  command('native-mir', 'cargo', [
    'test', '--locked', '-p', 'zryna-native-mir',
  ]),
  command('syntax-boundaries', 'cargo', [
    'test', '--locked', '-p', 'zryna-syntax', '--lib', 'v3::tests::',
  ]),
  command('portable-ir', 'cargo', [
    'test', '--locked', '-p', 'zryna-ir', '--lib', 'control_flow_v1',
  ]),
  command('control-flow-semantics', 'cargo', [
    'test', '--locked', '-p', 'zryna-semantics', '--lib', 'control_flow_v1',
  ]),
  command('native-link-run', 'cargo', [
    'test', '--locked', '-p', 'zryna-driver', '--lib', 'control_flow_native',
  ]),
  command('retained-stage-identity', 'cargo', [
    'test', '--locked', '-p', 'zryna-driver', '--lib', 'retained_stage_identity',
  ]),
  Object.freeze({
    ...command('module-closure', 'cargo', [...closure, '--include-ignored', '--test-threads=1']),
    discovery: Object.freeze([...closure, '--ignored', '--list']),
    inventory: Object.freeze([...closure, '--list']),
    resources: Object.freeze(resourceNames),
  }),
  command('workspace-source', 'cargo', [
    'test', '--locked', '-p', 'zryna-driver', '--lib', 'workspace_source::',
  ]),
]);

export function m2QuickCommandDigest(commands = M2_QUICK_COMMANDS) {
  return createHash('sha256').update(JSON.stringify(commands)).digest('hex');
}

export function validateM2QuickCommands(commands = M2_QUICK_COMMANDS) {
  if (m2QuickCommandDigest(commands) !== expectedCommandsSha256) {
    throw new Error('M2 quick commands differ from the frozen command set');
  }
  return commands;
}

function invoke(entry, args, timeout, spawn) {
  const result = spawn(entry.executable, args, {
    cwd: workspaceRoot,
    env: process.env,
    shell: false,
    encoding: 'utf8',
    maxBuffer: maximumOutputBytes,
    timeout,
    windowsHide: true,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw new Error(`${entry.id} could not complete: ${result.error.message}`);
  if (result.status !== 0 || result.signal) {
    throw new Error(`${entry.id} failed with exit status ${result.signal ?? result.status ?? 'unknown'}`);
  }
  return result.stdout;
}

function listedTests(output) {
  const lines = output.trim().split(/\r?\n/u).filter(Boolean);
  const summary = lines.pop();
  const names = new Set(lines.map(line => /^(\S+): test$/u.exec(line)?.[1]));
  if (summary !== `${lines.length} tests, 0 benchmarks` || names.size !== lines.length
      || names.has(undefined) || !lines.every(line => line.includes('module_closure'))) {
    throw new Error('module-closure malformed test inventory');
  }
  return names;
}

function runModuleClosure(entry, spawn) {
  const deadline = performance.now() + entry.timeout;
  function run(args) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error('module-closure exhausted its time limit');
    return invoke(entry, args, remaining, spawn);
  }

  // Refuse to opt future ignored tests into a resource-intensive run by accident.
  const ignored = listedTests(run(entry.discovery));
  if (ignored.size !== entry.resources.length || entry.resources.some(name => !ignored.has(name))) {
    throw new Error('module-closure ignored test inventory changed');
  }
  const expected = listedTests(run(entry.inventory));
  if (expected.size <= ignored.size || entry.resources.some(name => !expected.has(name))) {
    throw new Error('module-closure incomplete test inventory');
  }

  const lines = run(entry.args).trim().split(/\r?\n/u).filter(Boolean);
  const start = lines.shift();
  const result = lines.pop();
  const summary = /^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in \d+(?:\.\d+)?s$/u;
  if (start !== `running ${expected.size} tests` || summary.exec(result)?.[1] !== String(expected.size)
      || lines.length !== expected.size) {
    throw new Error('module-closure requires a complete successful test summary');
  }
  for (const line of lines) {
    const match = /^test (\S+) \.\.\. ok$/u.exec(line);
    if (!match || !expected.delete(match[1])) {
      throw new Error('module-closure requires every listed test to pass once');
    }
  }
}

export function runM2Quick(commands = M2_QUICK_COMMANDS, spawn = spawnSync) {
  for (const [index, entry] of commands.entries()) {
    process.stdout.write(`\n[m2-quick ${index + 1}/${commands.length}] ${entry.id}\n`);
    if (entry.id === 'module-closure') {
      runModuleClosure(entry, spawn);
    } else {
      invoke(entry, entry.args, entry.timeout, spawn);
    }
  }
  process.stdout.write(`\nM2 quick gate passed: ${commands.length} ordered checks.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    runM2Quick(validateM2QuickCommands());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
