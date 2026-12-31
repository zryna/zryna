import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PERFORMANCE_REPOSITORY_ID } from './cli-performance-hosted-expectations.mjs';

export const repository = 'zryna/zryna';
export const prefix = '/repos/' + repository;
export const workflowPath = '.github/workflows/native-host-facts.yml';
export const workflowName = 'Native Linux host facts (unqualified)';
const apiUrl = 'https://api.github.com' + prefix;
const runUrl = 'https://github.com/' + repository + '/actions/runs/';
const oid = /^[0-9a-f]{40}$/u;
const archiveDigest = /^sha256:[0-9a-f]{64}$/u;
const archiveLimit = 768 * 1024 ** 2;
const positive = value => Number.isSafeInteger(value) && value > 0;
const successful = value => value.status === 'completed' && value.conclusion === 'success';
const checkout = 'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const node = 'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020';
const pnpm = 'Run pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86';
const install = 'Run pnpm install --frozen-lockfile';
const sudoObserve = 'Collect exact bounded sudo observer only for denied namespace reads';
const observeUpload = 'Retain original unqualified facts and failures';
const syntheticTests = 'Run node --test tests/lifecycle-private.test.mjs '
  + 'tests/lifecycle-private-platform.test.mjs tests/lifecycle-private-workflow.test.mjs';
const upload = 'Run actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a';
const lifecycle = [
  ['Run dtolnay/rust-toolchain@4360b52568e2003a75bf9bc1d59f33a8e3fc893c', 'capture'],
  ['Run cargo fetch --locked', 'capture'],
  ['Capture immutable lifecycle inputs', 'capture'],
  ['Run the fixed private pair', 'execute'],
  ['Select protected observations for upload', 'execute'],
  [upload, 'capture'],
  [upload, 'execute'],
].map(([name, mode], i) => ({ name, mode, number: 6 + i }));

const runnerLabels = new Map([
  ['synthetic observer contracts (ubuntu-24.04)', 'ubuntu-24.04'],
  ['synthetic observer contracts (windows-2022)', 'windows-2022'],
  ['observe', 'ubuntu-24.04'],
  ['lifecycle', 'ubuntu-24.04'],
]);

export function validateLifecycleSelection({ commit, tree, capture, execute }) {
  assert(typeof commit === 'string' && oid.test(commit) && typeof tree === 'string' && oid.test(tree),
    'exact lifecycle Git commit and tree required');
  assert(positive(capture) && positive(execute) && capture !== execute, 'distinct positive lifecycle run IDs required');
}

export function verifyLifecycleSource({ commit, tree }, gitCommit, workflow, contents) {
  assert.equal(gitCommit.sha, commit, 'exact GitHub commit');
  assert.equal(gitCommit.tree.sha, tree, 'exact GitHub commit tree');
  assert(positive(workflow.id) && workflow.path === workflowPath && workflow.name === workflowName
    && workflow.state === 'active', 'active registered lifecycle workflow required');
  assert(contents.path === workflowPath && contents.type === 'file' && contents.encoding === 'base64'
    && typeof contents.content === 'string' && contents.content.length <= 128 * 1024,
  'bounded immutable lifecycle workflow contents');
  const base64 = contents.content.replaceAll('\n', '');
  const raw = Buffer.from(base64, 'base64');
  assert(raw.length > 0 && raw.length === contents.size && raw.toString('base64') === base64,
    'canonical workflow content bytes');
  const blob = createHash('sha1').update('blob ' + raw.length + '\0').update(raw).digest('hex');
  assert.equal(contents.sha, blob, 'exact lifecycle workflow Git blob');
  assert.equal(contents.git_url, apiUrl + '/git/blobs/' + blob, 'same GitHub blob identity');
  return workflow.id;
}

function repositoryIdentity(value) {
  assert(value.id === PERFORMANCE_REPOSITORY_ID && value.full_name === repository && value.fork === false,
    'canonical non-fork lifecycle repository');
}

function timestamp(value) {
  assert(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(value)
    && Number.isFinite(Date.parse(value)), 'GitHub lifecycle UTC timestamp');
  const parsed = Date.parse(value);
  assert.equal(new Date(parsed).toISOString().replace('.000Z', 'Z'), value, 'canonical GitHub lifecycle timestamp');
  return parsed;
}

export function verifyLifecycleRun(run, id, workflowId, { commit, tree }, now) {
  assert(run.id === id && run.run_attempt === 1 && run.workflow_id === workflowId
    && run.path === workflowPath && run.name === workflowName && run.event === 'workflow_dispatch'
    && run.head_branch === 'main' && run.head_sha === commit && positive(run.check_suite_id)
    && successful(run), 'successful first lifecycle attempt on exact main');
  assert(run.head_commit.id === commit && run.head_commit.tree_id === tree, 'exact workflow head commit and tree');
  repositoryIdentity(run.repository);
  repositoryIdentity(run.head_repository);
  const created = timestamp(run.created_at);
  const started = timestamp(run.run_started_at);
  const ended = timestamp(run.updated_at);
  assert(created <= started && started <= ended && ended <= now, 'successful lifecycle run chronology');
  return { created, started, ended };
}

function one(rows, name) {
  const matches = rows.filter(row => row.name === name);
  assert.equal(matches.length, 1, 'one selected record: ' + name);
  return matches[0];
}

function stepsFor(job, mode) {
  const { steps } = job;
  assert(Array.isArray(steps) && steps.length > 0 && steps.length <= 40
    && steps.every((step, i) => positive(step.number) && (i === 0 || step.number > steps[i - 1].number)),
  'bounded unique ordered job steps');
  let selected;
  const skipped = [];
  const required = ['Set up job', checkout, 'Complete job'];
  if (job.name === 'lifecycle') {
    required.push(node, pnpm, install);
    const roleNames = new Set(lifecycle.map(spec => spec.name));
    assert.equal(steps.filter(step => roleNames.has(step.name)).length, lifecycle.length, 'distinct lifecycle role steps');
    for (const spec of lifecycle) {
      const step = steps.find(row => row.number === spec.number);
      assert.equal(step?.name, spec.name, 'exact numbered lifecycle operation step');
      if (mode !== spec.mode) skipped.push(step);
      if (spec.name === upload && mode === spec.mode) selected = step;
    }
  } else if (job.name === 'observe') {
    required.push('Collect bounded ordinary observer facts', sudoObserve, observeUpload);
    const sudo = one(steps, sudoObserve);
    if (sudo.conclusion === 'skipped') skipped.push(sudo);
    selected = one(steps, observeUpload);
  } else {
    required.push(node, pnpm, install, 'Replay inert host and source-loader contracts',
      'Replay private lifecycle synthetic contracts', 'Run node --test tests/lifecycle-material-auth.test.mjs', syntheticTests);
  }
  for (const name of required) one(steps, name);
  assert(steps.every(step => step.status === 'completed'
    && step.conclusion === (skipped.includes(step) ? 'skipped' : 'success')), 'every required lifecycle step succeeded');
  return selected;
}

export function verifyLifecycleJobs(run, clock, list, mode) {
  assert(mode === 'capture' || mode === 'execute', 'known lifecycle role');
  assert(list.total_count === runnerLabels.size && list.jobs.length === runnerLabels.size,
    'complete lifecycle job inventory');
  const rows = [];
  for (const [name, label] of runnerLabels) {
    const job = one(list.jobs, name);
    assert(positive(job.id) && job.run_id === run.id && job.run_attempt === 1 && job.head_branch === 'main'
      && job.head_sha === run.head_sha && job.workflow_name === workflowName && successful(job),
    'exact successful lifecycle-platform job');
    assert.deepEqual(job.labels, [label], 'exact job host baseline');
    assert(positive(job.runner_id) && job.runner_group_id === 0 && job.runner_group_name === 'GitHub Actions'
      && job.runner_name === 'GitHub Actions ' + job.runner_id, 'GitHub-hosted job identity');
    assert.equal(job.html_url, runUrl + run.id + '/job/' + job.id, 'same canonical job address');
    const started = timestamp(job.started_at);
    const ended = timestamp(job.completed_at);
    assert(clock.started <= started && started <= ended && ended <= clock.ended, 'job within exact lifecycle attempt');
    const value = stepsFor(job, mode);
    const route = /^https:\/\/api\.github\.com\/repos\/zryna\/zryna\/check-runs\/([1-9][0-9]{0,15})$/u.exec(job.check_run_url);
    assert(route && positive(Number(route[1])), 'exact GitHub check-run address');
    rows.push({ job, checkId: Number(route[1]), upload: value, started, ended });
  }
  assert.equal(new Set(rows.map(row => row.job.id)).size, rows.length, 'unique lifecycle jobs');
  assert.equal(new Set(rows.map(row => row.checkId)).size, rows.length, 'unique lifecycle checks');
  assert(Math.max(rows[0].ended, rows[1].ended) <= Math.min(rows[2].started, rows[3].started),
    'both synthetic contracts precede observer and lifecycle execution');
  return rows;
}

export function verifyLifecycleCheck(run, { job, checkId }, check) {
  assert(check.id === checkId && check.name === job.name && check.head_sha === run.head_sha
    && check.check_suite.id === run.check_suite_id && check.app.slug === 'github-actions'
    && check.app.id === 15368 && successful(check) && check.details_url === job.html_url
    && check.html_url === job.html_url, 'exact successful GitHub Actions lifecycle check');
}

function artifactIdentity(artifact, run, row, now) {
  assert(positive(artifact.id) && positive(artifact.size_in_bytes) && artifact.size_in_bytes <= archiveLimit
    && typeof artifact.digest === 'string' && archiveDigest.test(artifact.digest), 'bounded lifecycle artifact archive descriptor');
  assert.equal(artifact.archive_download_url, apiUrl + '/actions/artifacts/' + artifact.id + '/zip', 'same canonical artifact route');
  const source = artifact.workflow_run;
  assert(source.id === run.id && source.head_branch === 'main' && source.head_sha === run.head_sha
    && source.repository_id === PERFORMANCE_REPOSITORY_ID && source.head_repository_id === PERFORMANCE_REPOSITORY_ID,
  'lifecycle artifact belongs to the exact same repository and run');
  const expiry = timestamp(artifact.expires_at);
  const created = timestamp(artifact.created_at);
  const start = timestamp(row.upload.started_at);
  const end = timestamp(row.upload.completed_at);
  assert(artifact.expired === false && expiry > now, 'unexpired lifecycle artifact');
  assert(row.started <= start && start <= created && created <= end && end <= row.ended && created < expiry,
    'lifecycle artifact created in the exact upload step');
}

export function selectLifecycleArtifact(run, jobs, list, mode, now) {
  const suffix = '-' + run.head_sha + '-' + run.id + '-1';
  assert(list.total_count === 2 && list.artifacts.length === 2, 'complete two-artifact lifecycle inventory');
  const selected = one(list.artifacts, 'lifecycle-' + mode + suffix);
  const facts = one(list.artifacts, 'native-host-facts' + suffix);
  assert.notEqual(selected.id, facts.id, 'distinct named lifecycle originals');
  artifactIdentity(selected, run, jobs.find(row => row.job.name === 'lifecycle'), now);
  artifactIdentity(facts, run, jobs.find(row => row.job.name === 'observe'), now);
  return selected;
}

export function verifyLifecycleArtifact(listed, detail) {
  for (const key of ['id', 'name', 'size_in_bytes', 'digest', 'created_at', 'expires_at', 'expired', 'archive_download_url']) {
    assert.equal(detail[key], listed[key], 'lifecycle list/detail artifact field: ' + key);
  }
  assert.deepEqual(detail.workflow_run, listed.workflow_run, 'same authenticated lifecycle artifact run');
}

export function verifyLifecycleOrder(capture, execute) {
  assert(capture.clock.ended <= execute.clock.created && capture.run.check_suite_id !== execute.run.check_suite_id
    && capture.artifact.id !== execute.artifact.id, 'capture completes before distinct lifecycle execution');
  const firstJobs = new Set(capture.jobs.map(row => row.job.id));
  const firstChecks = new Set(capture.jobs.map(row => row.checkId));
  assert(execute.jobs.every(row => !firstJobs.has(row.job.id) && !firstChecks.has(row.checkId)),
    'distinct capture and execution job and check IDs');
}
