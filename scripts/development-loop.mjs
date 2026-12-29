import { realpathSync } from 'node:fs';
import { checkedPath, portable } from './development-loop/source.mjs';
import { checkOnce, compare, watch } from './development-loop/workflow.mjs';

const usage = 'usage: development-loop.mjs check|watch|compare ENTRY --scope DIR --checker ABS [options]';

function parse([mode, entry, ...parameters]) {
  if (!['check', 'watch', 'compare'].includes(mode) || !portable(entry) || !entry.endsWith('.zry')) {
    throw new Error(usage);
  }
  const keys = new Set(['scope', 'checker', 'incremental']);
  if (mode === 'watch') {
    for (const key of ['interval', 'stdin-stop', 'restart', 'compiler', 'export', 'arg']) keys.add(key);
  } else if (mode === 'compare') {
    for (const key of ['clean-root', 'target', 'compiler', 'export', 'arg']) keys.add(key);
  }
  const options = { entry, args: [], interval: 250 };
  const values = new Map();
  for (let index = 0; index < parameters.length; index += 1) {
    const flag = parameters[index];
    const key = flag.slice(2);
    if (!flag.startsWith('--') || !keys.has(key) || values.has(key)) throw new Error(usage);
    if (key === 'stdin-stop') {
      values.set(key, true);
    } else {
      index += 1;
      const value = parameters[index];
      if (!value || value.startsWith('--')) throw new Error(usage);
      if (key === 'arg') {
        if (!/^(i32:(?:0|-?[1-9][0-9]{0,9})|bool:(?:true|false))$/.test(value)
          || value.startsWith('i32:') && (Number(value.slice(4)) | 0) !== Number(value.slice(4))
          || options.args.length === 8) throw new Error('invalid scalar argument');
        options.args.push(value);
      } else {
        values.set(key, value);
      }
    }
  }
  options.scope = values.get('scope');
  if (!portable(options.scope) || options.scope.startsWith('.') || !entry.startsWith(options.scope + '/')
    || !values.has('checker')) throw new Error(usage);
  options.checker = checkedPath(values.get('checker'));
  if (values.has('incremental')) options.incremental = checkedPath(values.get('incremental'));
  if (values.has('interval')) {
    options.interval = Number(values.get('interval'));
    if (!Number.isInteger(options.interval) || options.interval < 50 || options.interval > 2000) {
      throw new Error('watch interval must be 50–2000 milliseconds');
    }
  }
  options.stdinStop = values.has('stdin-stop');
  options.target = values.get('target') ?? values.get('restart');
  if (mode === 'compare' && (!options.target || !values.has('clean-root'))) throw new Error(usage);
  if (options.target) {
    const targets = ['javascript', 'webassembly'];
    if (process.platform === 'linux' && process.arch === 'x64') {
      targets.push('native');
      if (mode === 'compare') targets.push('all');
    }
    if (!targets.includes(options.target)) throw new Error('unsupported host execution target');
    if (!values.has('compiler') || !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(values.get('export') ?? '')) {
      throw new Error('execution requires an explicit compiler and scalar export');
    }
    options.compiler = checkedPath(values.get('compiler'));
    options.exported = values.get('export');
  } else if (values.has('compiler') || options.args.length || values.has('export')) {
    throw new Error('watch execution requires --restart');
  }
  if (mode === 'compare') options.cleanRoot = checkedPath(values.get('clean-root'), true);
  return { mode, options };
}

async function main() {
  if (!['linux', 'win32'].includes(process.platform) || process.arch !== 'x64') {
    throw new Error('development loop supports x86-64 Linux and Windows');
  }
  const { mode, options } = parse(process.argv.slice(2));
  const root = realpathSync(process.cwd());
  const emit = record => process.stdout.write(JSON.stringify(record) + '\n');
  const cancellation = new AbortController();
  const stop = () => cancellation.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (options.stdinStop) {
    let received = '';
    process.stdin.on('data', bytes => {
      received += bytes.toString('utf8');
      if (received === 'stop\n' || received === 'stop\r\n') stop();
      else if (!'stop\r\n'.startsWith(received) && !'stop\n'.startsWith(received)) stop();
    });
    process.stdin.on('end', stop);
  }
  try {
    if (mode === 'watch') return await watch(root, options, emit, cancellation.signal);
    if (mode === 'compare') return await compare(root, options, emit, cancellation.signal);
    return await checkOnce(root, options, emit, cancellation.signal);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (options.stdinStop) process.stdin.pause();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(JSON.stringify({ event: 'unavailable', error: error.message }) + '\n');
  process.exitCode = 2;
}
