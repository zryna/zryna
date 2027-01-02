import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCanonical, readStableFile } from '../m4/registry-files.mjs';

const targets = ['x86_64-unknown-linux-gnu', 'x86_64-pc-windows-msvc'];
const expected = {
  install: '0.2.3', cliJs: 42, cliWasm: 42,
  scalarJs: 9, scalarWasm: 26, m2Js: 10, m2Wasm: -6, editorChecks: true,
};
const workflows = Object.keys(expected);
const maximum = 16;
const digest = (value, size) => typeof value === 'string' && value.length === size && /^[a-f0-9]+$/u.test(value);
const opaque = value => digest(value, 32);
const pair = (value, check) => Array.isArray(value) && value.length === 2 && value.every(check);
const keys = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));

function roster(review) {
  if (!keys(review, ['format', 'reviewer', 'source', 'targets', 'hosts']) ||
      review.format !== 'zryna.beta-pilot-review.v1' || !opaque(review.reviewer) ||
      !pair(review.source, value => digest(value, 40)) || !keys(review.targets, targets) ||
      !targets.every(target => pair(review.targets[target], value => digest(value, 64))) ||
      new Set(targets.flatMap(target => review.targets[target])).size !== 4 ||
      !Array.isArray(review.hosts) || review.hosts.length > maximum) {
    throw new Error('invalid pilot review selection');
  }
  const hosts = new Map();
  for (const host of review.hosts) {
    if (!keys(host, ['id', 'participant', 'target', 'clean']) ||
        !opaque(host.id) || !opaque(host.participant) || !targets.includes(host.target) ||
        typeof host.clean !== 'boolean' || hosts.has(host.id) || host.participant === review.reviewer) {
      throw new Error('invalid pilot host enrollment');
    }
    hosts.set(host.id, host);
  }
  return hosts;
}

function validExit(exit, target) {
  if (exit === null) return true;
  if (!Number.isSafeInteger(exit)) return false;
  // Windows tools report the same 32 bits as either a signed or an unsigned value.
  return target === 'x86_64-pc-windows-msvc'
    ? exit >= -2147483648 && exit <= 4294967295
    : exit >= 0 && exit <= 255;
}

function validRow(row, value, target) {
  switch (row?.status) {
    case 'pass':
      return keys(row, ['status', 'value']) && row.value === value;
    case 'not run':
      return keys(row, ['status']);
    case 'fail':
    case 'blocked':
      return keys(row, ['status', 'code', 'exit', 'issue']) &&
        (row.code === null || (typeof row.code === 'string' && /^ZRYNA-[A-Z][0-9]{4}$/u.test(row.code))) &&
        validExit(row.exit, target) &&
        (row.issue === null || (Number.isSafeInteger(row.issue) && row.issue > 0));
    default:
      return false;
  }
}

function matchCandidate(report, review, hosts) {
  if (report.participant === review.reviewer) return { status: 'self-report' };
  const host = hosts.get(report.host);
  if (!host || report.participant !== host.participant || report.target !== host.target) {
    return { status: 'unmatched-enrollment' };
  }
  const [archive, setup] = review.targets[host.target];
  if ((report.archive[0] !== null && report.archive[0] !== archive) ||
      (report.setup[0] !== null && report.setup[0] !== setup)) return { status: 'other-candidate' };
  const missingExpected = ['archive', 'setup'].filter(key => report[key][0] === null);
  // Only a complete expected pair identifies a candidate for duplicate accounting.
  if (missingExpected.length) return { missingExpected };
  return { host, archive, setup };
}

function examine(report, review, hosts) {
  if (!keys(report, ['format', 'host', 'participant', 'target', 'source', 'archive', 'setup', 'rows']) ||
      report.format !== 'zryna.beta-pilot-report.v1' || !opaque(report.host) || !opaque(report.participant) ||
      !pair(report.source, value => value === null || digest(value, 40)) ||
      ![report.archive, report.setup].every(value => pair(value, hash => hash === null || digest(hash, 64)))) {
    return { status: 'invalid-report' };
  }
  const { host, archive, setup, missingExpected, status: mismatch } = matchCandidate(report, review, hosts);
  // Keep malformed rows invalid while counting reports matched to this host and candidate.
  if (!keys(report.rows, workflows) ||
      !workflows.every(name => validRow(report.rows[name], expected[name], report.target))) {
    return { host, status: 'invalid-report' };
  }
  if (mismatch) return { status: mismatch };
  const handoff = !missingExpected && report.archive[1] === archive && report.setup[1] === setup &&
    report.source.every((value, index) => value === review.source[index]);
  const install = report.rows.install.status;
  const laterRun = workflows.slice(1).some(name => ['pass', 'fail'].includes(report.rows[name].status));
  if (!handoff && (install !== 'blocked' || laterRun)) {
    return { host, status: 'workflow-after-handoff-mismatch' };
  }
  if (install !== 'pass' && laterRun) return { host, status: 'workflow-before-install' };
  const followUp = workflows.filter(name => report.rows[name].status !== 'pass')
    .map(name => ({ name, ...report.rows[name] }));
  if (missingExpected) {
    return { result: { status: 'handoff-blocked', target: report.target, missingExpected, followUp } };
  }
  const status = !handoff ? 'handoff-blocked' : followUp.length ? 'follow-up-needed' : 'fixed-workflows-reported';
  return { host, result: { status, target: host.target, clean: host.clean, followUp } };
}

export function inspectPilot(review, reports) {
  const hosts = roster(review);
  if (!Array.isArray(reports) || reports.length > maximum) throw new Error('invalid report count');
  const checked = reports.map(report => examine(report, review, hosts));
  const tally = new Map();
  for (const { host } of checked) {
    if (host) tally.set(host.id, (tally.get(host.id) ?? 0) + 1);
  }
  const results = checked.map(({ host, result, status }, index) => ({
    report: index + 1,
    ...(result && host && tally.get(host.id) > 1 ? { status: 'duplicate-host' } : result ?? { status }),
  }));
  const missingClean = targets.filter(target => !results.some(row =>
    row.target === target && row.clean && row.status === 'fixed-workflows-reported'));
  return { format: 'zryna.beta-pilot-intake.v1', scope: 'local-review-only', missingClean, results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const load = file => parseCanonical(readStableFile(resolve(file), 16 * 1024, 'pilot input'), 'pilot input');
  const [selection, ...files] = process.argv.slice(2);
  try {
    if (!selection || files.length > maximum) throw new Error();
    const output = inspectPilot(load(selection), files.map(file => {
      try { return load(file); } catch { return null; }
    }));
    console.log(JSON.stringify(output, null, 2));
    if (output.missingClean.length || output.results.some(row => row.status !== 'fixed-workflows-reported')) {
      process.exitCode = 1;
    }
  } catch {
    console.error('Use a canonical pilot review JSON file followed by up to 16 canonical report files.');
    process.exitCode = 2;
  }
}
