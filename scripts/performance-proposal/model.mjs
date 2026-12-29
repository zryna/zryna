import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const digest = data => createHash('sha256').update(data).digest('hex');
export const identity = value => digest(JSON.stringify(value));
export const entry = 'tests/local-performance-proposal/main.zry';
export const targets = Object.freeze(['javascript', 'webassembly']);
export const samples = 5;
export const repeats = 1024;
export const maxTrialMs = 150_000;
export const maxCheckoutFiles = 8192;
export const maxCheckoutBytes = 192 * 1024 * 1024;

const header = [
  'export function scale(value: i32, count: i32): i32 {',
  '  if (count < 1) { return 0; }',
  '  if (count > 32768) { return 0; }',
];
const loop = [
  '  let result: i32 = 0;',
  '  let index: i32 = 0;',
  '  while (index < count) {',
  '    result = result + value;',
  '    index = index + 1;',
  '  }',
  '  return result;',
];
const render = body => [...header, ...body, '}', ''].join('\n');
export const baseline = render(loop);
const multiply = ['  return value * count;'];
export const controls = Object.freeze({
  cached: Object.freeze({ mode: 'direct-mapped-i32-v1', slots: 2 ** 21, bytes: 24 * 1024 ** 2 }),
  interrupted: Object.freeze({ mode: 'omit-final-candidate-v1', pair: samples, exitCode: 86 }),
});
const changes = Object.freeze({
  correct: multiply,
  cached: multiply,
  interrupted: multiply,
  wrong: ['  if (value < 0) { return 0; }', '  return value * count;'],
});

const freezeRows = rows => Object.freeze(rows.map(row => Object.freeze(row)));
export const corpus = Object.freeze({
  probeShort: freezeRows([[23, 1], [17, 1], [11, 1], [7, 1]]),
  probeLong: freezeRows([[23, 32768], [17, 31764], [11, 28122], [7, 30604]]),
  fresh: freezeRows([[19, 24576], [33, 32768], [2147483647, 21903], [7, 16385],
    [0, 16384], [29, 0], [57, -1], [2, 32769]]),
  heldOut: freezeRows([[-19, 21799], [-2147483648, 32767], [2147483647, 16384],
    [1773, 28621], [1, 1], [-1, -2147483648], [17, 2147483647], [9, 0]]),
});

const percentages = Object.freeze({
  bottleneckPercent: 150,
  freshWallPercent: 85,
  heldOutWallPercent: 90,
  memoryRatioPercent: 110,
  wallSpreadPercent: 60,
  memorySpreadPercent: 20,
  peakLimitKiB: 131072,
});
export const budgets = Object.freeze({ javascript: percentages, webassembly: percentages });

export function exactResult(value, count) {
  return count < 1 || count > 32768 ? 0 : Number(BigInt.asIntN(32, BigInt(value) * BigInt(count)));
}

export function makePlan(commit, compilerSha256, variant, clientSha256) {
  if (!Object.hasOwn(changes, variant) || !/^[0-9a-f]{40}$/.test(commit)
    || !/^[0-9a-f]{64}$/.test(compilerSha256) || clientSha256.length !== 7
    || !clientSha256.every(value => /^[0-9a-f]{64}$/.test(value))) {
    throw new Error('unrecognized fixture or tool identity');
  }
  const plan = {
    format: 'zryna.local-performance-proposal.v1',
    commit, compilerSha256, clientSha256, host: process.platform + '-' + process.arch,
    node: process.version, entry, variant, targets, samples, repeats, maxTrialMs, budgets,
    maxCheckoutFiles, maxCheckoutBytes,
    ...(Object.hasOwn(controls, variant) ? { control: controls[variant] } : {}),
    baselineSha256: digest(baseline), candidateSha256: digest(render(changes[variant])),
    freshSha256: identity(corpus.fresh), heldOutSha256: identity(corpus.heldOut),
    probeSha256: identity([corpus.probeShort, corpus.probeLong]),
    wallMethod: 'node-hrtime-batch-ns',
    memoryMethod: 'node-process-maxrss-kib',
  };
  return { ...plan, approval: identity(plan) };
}

function diff(before, after) {
  return [
    'diff --git a/' + entry + ' b/' + entry,
    '--- a/' + entry,
    '+++ b/' + entry,
    '@@ -' + header.length + ',' + (before.length + 2) + ' +' + header.length + ',' + (after.length + 2) + ' @@',
    ' ' + header.at(-1),
    ...before.map(line => '-' + line),
    ...after.map(line => '+' + line),
    ' }',
    '',
  ].join('\n');
}

export function proposal(plan) {
  const body = changes[plan.variant];
  return {
    path: entry, before: baseline, after: render(body),
    ...(Object.hasOwn(controls, plan.variant) ? { execution: controls[plan.variant], restore: 'direct' } : {}),
    patch: diff(loop, body), reversePatch: diff(body, loop),
  };
}

export function admitPatch(plan, patch) {
  if (!isDeepStrictEqual(patch, proposal(plan))) throw new Error('candidate modifies protected material or scope');
  return patch.after;
}

const median = values => [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
const ratioPass = (left, right, percent) => BigInt(left) * 100n <= BigInt(right) * BigInt(percent);
const valid = value => Number.isSafeInteger(value) && value > 0;
const spreadPass = (values, allowed) => ratioPass(Math.max(...values) - Math.min(...values), median(values), allowed);

function cellSummary(pairs) {
  const read = (variant, metric) => pairs.map(pair => pair[variant][metric]);
  return {
    oldWall: read('baseline', 'ns'), newWall: read('candidate', 'ns'),
    oldMemory: read('baseline', 'rssKiB'), newMemory: read('candidate', 'rssKiB'),
  };
}

function budgetResult(pairs, budget, wallLimit) {
  const order = index => index % 2 === 0 ? 'baseline-first' : 'candidate-first';
  const complete = Array.isArray(pairs) && pairs.length === samples && pairs.every((pair, index) =>
    pair.order === order(index) && ['baseline', 'candidate'].every(variant =>
      pair[variant]?.correct === true && valid(pair[variant].ns) && valid(pair[variant].rssKiB)));
  if (!complete) return { status: 'insufficient-pairs' };
  const { oldWall, newWall, oldMemory, newMemory } = cellSummary(pairs);
  const metrics = {
    baselineMedianNs: median(oldWall), candidateMedianNs: median(newWall),
    baselineMedianKiB: median(oldMemory), candidateMedianKiB: median(newMemory),
    candidateMaxRssKiB: Math.max(...newMemory),
  };
  function withStatus(status) { return { status, ...metrics }; }
  if (metrics.candidateMaxRssKiB > budget.peakLimitKiB
    || !ratioPass(metrics.candidateMedianKiB, metrics.baselineMedianKiB, budget.memoryRatioPercent)) {
    return withStatus('memory-regression');
  }
  if (![oldWall, newWall].every(values => spreadPass(values, budget.wallSpreadPercent))
    || ![oldMemory, newMemory].every(values => spreadPass(values, budget.memorySpreadPercent))) {
    return withStatus('noisy');
  }
  if (!ratioPass(metrics.candidateMedianNs, metrics.baselineMedianNs, wallLimit)
    || !ratioPass(Math.max(...newWall), Math.max(...oldWall), 100)) {
    return withStatus('wall-budget-not-met');
  }
  return withStatus('passes-local-budget');
}

export function bottleneck(probe, target) {
  const budget = budgets[target];
  return probe?.short?.correct === true && probe?.long?.correct === true
    && valid(probe.short.ns) && valid(probe.long.ns)
    && BigInt(probe.long.ns) * 100n >= BigInt(probe.short.ns) * BigInt(budget.bottleneckPercent);
}

export function decide(evidence) {
  const rows = targets.map(target => {
    const entry = evidence[target];
    if (entry?.correct === false) return { target, status: 'correctness-rejected' };
    if (entry?.correct !== true || !bottleneck(entry.probe, target)) return { target, status: 'insufficient-evidence' };
    const budget = budgets[target];
    const fresh = budgetResult(entry.fresh, budget, budget.freshWallPercent);
    const heldOut = budgetResult(entry.heldOut, budget, budget.heldOutWallPercent);
    const status = [fresh, heldOut].find(row => row.status !== 'passes-local-budget')?.status ?? 'passes-local-budget';
    return { target, status, fresh, heldOut };
  });
  return {
    status: rows.every(row => row.status === 'passes-local-budget') ? 'recommend-review' : 'no-recommendation',
    targets: rows,
    review: 'pending',
    uncertainty: 'Local scalar workload and Node process metrics on the recorded host. No native or release qualification.',
  };
}
