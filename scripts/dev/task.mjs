import { readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { declaredSymbol, validDigest } from './semantic-graph.mjs';
import { semantic } from './semantic.mjs';
import { checkedPath, requirements, taskPreview } from './task-spec.mjs';
import { workspace } from './workspace.mjs';

function request() {
  if (process.stdin.isTTY) throw new Error('pipe a compact task request to standard input');
  const bytes = Buffer.alloc(8193);
  let n = 0;
  while (n < bytes.length) {
    const count = readSync(0, bytes, n, bytes.length - n);
    if (!count) break;
    n += count;
  }
  if (n === bytes.length) throw new Error('task request exceeds 8192 bytes');
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(bytes.subarray(0, n)).replace(/\r?\n$/u, '');
    const input = JSON.parse(raw);
    if (JSON.stringify(input) !== raw) throw new Error();
    requirements(input);
    return input;
  } catch {
    throw new Error('expected one compact zryna.task-request.v1 record');
  }
}

function preview() {
  let args;
  try {
    const string = { type: 'string' };
    args = parseArgs({ options: { binary: string, symbol: string, revision: string,
      tokens: string, text: { type: 'boolean' } }, tokens: true, allowPositionals: true });
    if (args.positionals.length !== 1 ||
        args.tokens.filter(t => t.kind === 'option').length !== Object.keys(args.values).length) throw new Error();
  } catch {
    throw new Error('expected ENTRY --binary EXE --symbol FILE::NAME --revision SOURCE_SHA [--tokens N] [--text]');
  }
  const { binary, symbol, revision, tokens = '1024', text } = args.values;
  const entry = checkedPath(args.positionals[0]);
  if (!binary || !validDigest(revision) || !declaredSymbol(symbol).includes('::')
      || !/^[1-9]\d{2,3}$/u.test(tokens) || Number(tokens) < 256 || Number(tokens) > 8192) {
    throw new Error('invalid task options');
  }
  const input = request();
  const [selectedPath] = symbol.split('::', 1);
  if (input.allowedFiles?.some(path => path !== selectedPath)) throw new Error('invalid task request');
  let page;
  try {
    const project = workspace(fileURLToPath(new URL('../../', import.meta.url)));
    page = semantic(project, { entry, binary, symbol, tokens: 8192 });
  } catch {
    throw new Error('verified context unavailable');
  }
  const packet = taskPreview(page, input, { entry, symbol, revision, tokens: Number(tokens) });
  if (text && !packet.prompt) throw new Error('raise --tokens to fit a complete task');
  console.log(text ? packet.prompt : JSON.stringify(packet));
}

try {
  preview();
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
