import fixture from './performance-scorer-rss-v1.json' with { type: 'json' };

const [variant, workload] = process.argv.slice(2);
if (!['baseline', 'candidate', 'missing'].includes(variant) || !Object.hasOwn(fixture.inputs, workload)) {
  throw new Error('invalid resource control');
}
// This declared synthetic failure deliberately produces no measurement.
if (variant === 'missing') process.exit(fixture.missingExit);

// Write to the entire fixed-size buffer so the test actually uses resident memory.
const extra = variant === 'candidate' ? Buffer.alloc(fixture.extraBytes, 17) : null;
function triangularByAddition(length) {
  let total = 0;
  for (let number = 1; number <= length; number += 1) total += number;
  return total;
}

const rows = fixture.inputs[workload];
const actual = rows.map(triangularByAddition);
function batch(iterations) {
  let total = 0;
  for (let index = 0; index < iterations; index += 1) {
    for (const length of rows) total += triangularByAddition(length);
  }
  return total;
}

batch(16);
const start = process.hrtime.bigint();
const checksum = batch(fixture.batchIterations);
const ns = Number(process.hrtime.bigint() - start);
if (extra !== null && extra.at(-1) !== 17) throw new Error('resource control buffer changed');
process.stdout.write(JSON.stringify({
  format: fixture.format, variant, workload, actual, checksum, ns,
  rssKiB: process.resourceUsage().maxRSS,
}) + '\n');
