import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { corpus, repeats } from './model.mjs';

const [file, target, workload, digest] = process.argv.slice(2);
const stat = lstatSync(file);
if (!stat.isFile() || stat.size > 524288 || !Object.hasOwn(corpus, workload)) {
  throw new Error('invalid isolated workload');
}
const bytes = readFileSync(file);
if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('artifact bytes changed');
let run;
if (target === 'javascript') {
  const module = await import('data:text/javascript;base64,' + bytes.toString('base64'));
  run = module.scale;
} else if (target === 'webassembly') {
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length) throw new Error('artifact requires host imports');
  run = new WebAssembly.Instance(module).exports.scale;
} else {
  throw new Error('unsupported target');
}
if (typeof run !== 'function') throw new Error('expected fixed scalar export');

const rows = corpus[workload];
const actual = rows.map(([value, count]) => run(value, count));
if (!actual.every(value => Number.isInteger(value) && (value | 0) === value)) {
  throw new Error('artifact returned a value outside i32');
}
function workloadSum(iterations) {
  let sum = 0;
  for (let repetition = 0; repetition < iterations; repetition += 1) {
    for (const [value, count] of rows) sum = (sum + run(value, count)) | 0;
  }
  return sum;
}
workloadSum(64);
const start = process.hrtime.bigint();
const checksum = workloadSum(repeats);
const ns = Number(process.hrtime.bigint() - start);
process.stdout.write(JSON.stringify({ ns, rssKiB: process.resourceUsage().maxRSS, actual, checksum }) + '\n');
