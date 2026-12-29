import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closed } from './semantic-graph.mjs';
import { semantic } from './semantic.mjs';
import { taskPreview } from './task-spec.mjs';
import { digest } from './workspace.mjs';

const entry = 'main.zry';
const symbol = entry + '::missing';
const template = body => 'export function missing(known: i32, total: i32): i32 {\n' + body + '\n}\n';
const seed = template('  return 0;');
const subtract = template('  return total - known;');
const positive = template('  if (total < known) {\n    return 0;\n  }\n  return total - known;');
const reverse = template('  return known - total;');

export const changes = Object.freeze({
  subtract, positive, reverse, typo: template('  return total − known;'),
});

const updateCases = [
  { args: [2, 4], expected: 2 }, { args: [5, 2], expected: 0 },
  { args: [0, 0], expected: 0 }, { args: [1, -2147483648], expected: 0 },
  { args: [-1, 2147483647], expected: -2147483648 },
];

export const paths = Object.freeze([entry, 'examples.json', 'README.md']);

export function sourceFor(proposal) {
  if (!closed(proposal, ['path', 'text']) || proposal.path !== entry
      || !Object.values(changes).includes(proposal.text)) throw new Error('proposal outside the reviewed sample');
  return proposal.text;
}

export function render(text, goal, examples) {
  const description = goal === 'subtract'
    ? 'Return total minus known, with signed i32 wrapping.'
    : 'Return zero when total is smaller than known. Otherwise subtract with signed i32 wrapping.';
  return {
    [entry]: text,
    'examples.json': JSON.stringify(examples, null, 2) + '\n',
    'README.md': ['# Missing addend', '', description, '',
      'Call `missing(known, total)` with two i32 values. The examples use that argument order.', '',
      ...examples.map(row => '- `missing(' + row.args.join(', ') + ')` returns `' + row.expected + '`.'),
      ''].join('\n'),
  };
}

// Read the task from a real, verified declaration. No proposal controls the oracle.
export function describe(source, goal, binary) {
  if (goal !== 'subtract' && goal !== 'positive') throw new Error('unsupported sample requirement');
  const root = mkdtempSync(join(tmpdir(), 'zr-plan-'));
  try {
    writeFileSync(join(root, entry), source ?? seed, { flag: 'wx', mode: 0o600 });
    const page = semantic({ root, registryHash: digest('missing-addend-v1') }, { entry, symbol, binary, tokens: 8192 });
    const request = { format: 'zryna.task-request.v1', allowedFiles: [entry], goal: 'missing-addend' };
    if (goal === 'positive') Object.assign(request, { goal: 'verify-examples', examples: updateCases });
    const packet = taskPreview(page, request, { entry, symbol, revision: page.sourceRevision, tokens: 2048 });
    if (packet.status !== 'review') throw new Error('unresolved sample requirement');
    return packet;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 2 });
  }
}
