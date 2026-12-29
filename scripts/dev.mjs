import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { workspace, impact } from './dev/workspace.mjs';
import { context, delta, previousPage } from './dev/context.mjs';
import { check } from './dev/check.mjs';
import { observe } from './dev/ci.mjs';
import { semantic } from './dev/semantic.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const usage = [
  'node scripts/dev.mjs contract [id|path] [--proof OFFSET]',
  'node scripts/dev.mjs context <name|path[:line]> [--scope <member|directory>] [--compact | --evidence | --around 1..20]',
  '    [--tokens 256..8192] [--offset N --revision HASH] [--delta < previous.json]',
  'node scripts/dev.mjs semantic ENTRY --binary EXE [--symbol NAME|PATH::NAME] [--tokens 256..8192] [--hints]',
  '    [--cursor CURSOR | --delta PREVIOUS_DIGEST | --impact PREVIOUS_DIGEST] [--revision HASH]',
  'node scripts/dev.mjs impact [member|path] [--base FULL_SHA]',
  'node scripts/dev.mjs check <member|preflight|m0|all> [--verbose]',
  'node scripts/dev.mjs ci RUN_ID [--sha FULL_SHA] [--attempt N] [--wait SECONDS]',
  'Guide: docs/DEVELOPMENT_CONTEXT.md',
].join('\n');

function parse(args, strings, flags = []) {
  const options = Object.fromEntries([
    ...strings.map(name => [name, { type: 'string' }]),
    ...flags.map(name => [name, { type: 'boolean' }]),
  ]);
  const { values, positionals, tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true });
  if (positionals.length > 1 || tokens.filter(t => t.kind === 'option').length !== Object.keys(values).length
      || Object.values(values).includes('') || positionals.includes('')) throw new Error('invalid arguments');
  return [positionals[0], values];
}

function number(value, min, max) {
  if (value === undefined) return undefined;
  if (!/^(0|[1-9]\d*)$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error('expected an integer in ' + min + '..' + max);
  }
  return Number(value);
}

async function main(command, args) {
  if (command === 'contract') {
    const [key, { proof }] = parse(args, ['proof']);
    const { contract } = await import('./dev/contract.mjs');
    return contract(root, key, number(proof, 0, 9999));
  }
  if (command === 'ci') {
    const [run, { sha, attempt, wait }] = parse(args, ['sha', 'attempt', 'wait']);
    if (!run || (sha && !/^[a-f0-9]{40}$/.test(sha))) throw new Error('expected run ID and optional full commit');
    return observe(root, number(run, 1, Number.MAX_SAFE_INTEGER), {
      sha, attempt: number(attempt, 1, 99999), wait: number(wait, 1, 86400),
    });
  }
  if (command === 'semantic') {
    const [entry, values] = parse(args, ['binary', 'symbol', 'tokens', 'cursor', 'revision', 'delta', 'impact'], ['hints']);
    let project;
    try {
      project = workspace(root);
    } catch {
      throw new Error('semantic queries require a complete trusted checkout');
    }
    return semantic(project, { ...values, entry, tokens: number(values.tokens, 256, 8192) });
  }
  const project = workspace(root);
  if (command === 'impact') {
    const [path, { base }] = parse(args, ['base']);
    return impact(project, path, base);
  }
  if (command === 'check') {
    const [choice, { verbose }] = parse(args, [], ['verbose']);
    return check(project, choice, verbose);
  }
  if (command === 'context') {
    const [query, values] = parse(args, ['scope', 'tokens', 'offset', 'revision', 'around'], ['evidence', 'delta', 'compact']);
    if (values.compact && values.delta) throw new Error('--compact cannot use --delta');
    if (values.evidence && values.around) throw new Error('choose --evidence or --around');
    const page = context(project, query, {
      ...values, around: number(values.around, 1, 20),
      tokens: number(values.tokens, 256, 8192), offset: number(values.offset, 0, 50_000),
    });
    return values.delta ? delta(page, previousPage()) : page;
  }
  throw new Error('unknown command, use --help');
}

try {
  const [, , command, ...args] = process.argv;
  if (!command || command === '--help') console.log(usage);
  else {
    const result = await main(command, args);
    console.log(JSON.stringify(result));
    process.exitCode = result.exit ?? 0;
  }
} catch (error) {
  console.error(JSON.stringify({ error: 'development', message: error.message.slice(0, 320) }));
  process.exitCode = 2;
}
