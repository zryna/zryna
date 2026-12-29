import { createInterface } from 'node:readline';

const iterations = 60;

function source() {
  const helpers = Array.from({ length: 64 }, (_, index) =>
    `function helper${index}(n: i32): i32 {
  let count: i32 = n;
  let total: i32 = ${index};
  while (count > 0) { total = total + count; count = count - 1; }
  if (total < n) { return n; }
  return total;
}`);
  return [
    'import { leaf } from "./dep.zry";',
    ...helpers,
    'export function main(n: i32): i32 { return helper0(leaf(n)); }',
  ].join('\n');
}

function emitRequests() {
  const main = source();
  for (let revision = 1; revision <= iterations; revision += 1) {
    const dep = `export function leaf(n: i32): i32 { return n + ${revision}; }`;
    const prefix = revision % 11 === 0 ? '// A shift in source positions.\n' : '';
    process.stdout.write(`${JSON.stringify({
      revision, entry: 'main.zry', documents: [
        { path: 'main.zry', version: revision, text: prefix + main },
        { path: 'dep.zry', version: revision, text: dep },
      ],
    })}\n`);
  }
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function summarize() {
  const lines = createInterface({ input: process.stdin });
  const rows = [];
  for await (const line of lines) rows.push(JSON.parse(line));
  if (rows.length !== iterations || rows.some(row => !row.ir_sha256)) {
    throw new Error('Expected every benchmark sequence revision to have verified IR.');
  }
  const edits = rows.slice(1);
  const times = edits.map(row => row.elapsed_us);
  const compared = rows.every(row => row.comparison);
  const cold = compared ? edits.map(row => row.comparison.cold_elapsed_us) : null;
  process.stdout.write(`${JSON.stringify({
    revisions: rows.length,
    first_us: rows[0].elapsed_us,
    edit_median_us: percentile(times, 0.5),
    edit_p95_us: percentile(times, 0.95),
    comparison_cold_edit_median_us: cold ? percentile(cold, 0.5) : null,
    comparison_cold_edit_p95_us: cold ? percentile(cold, 0.95) : null,
    max_retained_bytes: Math.max(...rows.map(row => row.retained_bytes)),
    bodies_reused: rows.reduce((count, row) => count + row.impact.reused.length, 0),
    mismatches: compared ? rows.filter(row => row.comparison.matched === false).length : null,
    source_changes: compared ? rows.filter(row => row.comparison.status === 'source-changed').length : null,
    source_unconfirmed: compared ? rows.filter(row => row.comparison.status === 'source-unconfirmed').length : null,
    incorrect_reuse: compared ? rows.filter(row => row.comparison.incorrect_reuse).length : null,
  })}\n`);
}

if (process.argv.length !== 3) throw new Error('Pass --requests or --summarize.');
if (process.argv[2] === '--requests') emitRequests();
else if (process.argv[2] === '--summarize') await summarize();
else throw new Error('Pass --requests or --summarize.');
