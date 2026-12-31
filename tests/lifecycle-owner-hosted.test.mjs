import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acquireLifecycleRuns, lifecycleViews, lifecycleWindow, requireStableViews,
} from '../scripts/stability-gates/lifecycle-owner-hosted.mjs';
import {
  prefix, repository, workflowPath, workflowName, selectLifecycleArtifact, validateLifecycleSelection,
  verifyLifecycleArtifact, verifyLifecycleCheck, verifyLifecycleJobs, verifyLifecycleOrder,
  verifyLifecycleRun, verifyLifecycleSource,
} from '../scripts/stability-gates/lifecycle-owner-platform.mjs';

const source = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
const repo = { id: 1350402316, full_name: repository, fork: false };
const workflow = { id: 500, path: workflowPath, name: workflowName, state: 'active' };
const ok = { status: 'completed', conclusion: 'success' };
const now = Date.parse('2001-08-01T02:00:00Z');
const checkout = 'Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const setupNode = 'Run actions/setup-node@820762786026740c76f36085b0efc47a31fe5020';
const pnpm = 'Run pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86';
const install = 'Run pnpm install --frozen-lockfile';
const upload = 'Run actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a';

function fixture(mode) {
  const isCapture = mode === 'capture';
  const id = isCapture ? 101 : 202;
  const when = seconds => '2001-08-01T' + (isCapture ? '00' : '01') + ':00:' + seconds + 'Z';
  const run = {
    ...ok, id, run_attempt: 1, workflow_id: workflow.id, check_suite_id: id + 333,
    name: workflowName, path: workflowPath, head_branch: 'main', head_sha: source.commit, event: 'workflow_dispatch',
    head_commit: { id: source.commit, tree_id: source.tree }, repository: repo, head_repository: repo,
    created_at: when('00'), run_started_at: when('01'), updated_at: when('10'),
  };
  const buildSteps = ['Set up job', checkout, 'Replay inert host and source-loader contracts',
    setupNode, pnpm, install, 'Replay private lifecycle synthetic contracts',
    'Run node --test tests/lifecycle-material-auth.test.mjs',
    'Run node --test tests/lifecycle-private.test.mjs tests/lifecycle-private-platform.test.mjs '
      + 'tests/lifecycle-private-workflow.test.mjs', 'Complete job'];
  const factsSteps = ['Set up job', checkout, 'Collect bounded ordinary observer facts',
    'Collect exact bounded sudo observer only for denied namespace reads',
    'Retain original unqualified facts and failures', 'Complete job'];
  const lifecycleSteps = ['Set up job', checkout, setupNode, pnpm, install,
    'Run dtolnay/rust-toolchain@4360b52568e2003a75bf9bc1d59f33a8e3fc893c', 'Run cargo fetch --locked',
    'Capture immutable lifecycle inputs', 'Run the fixed private pair', 'Select protected observations for upload',
    upload, upload, 'Complete job'];
  function job(name, label, names, offset, contracts, skipped = []) {
    const jobId = id * 10 + offset;
    return {
      ...ok, id: jobId, run_id: run.id, run_attempt: 1, name, workflow_name: workflowName,
      head_branch: 'main', head_sha: source.commit, labels: [label], runner_id: jobId,
      runner_group_id: 0, runner_group_name: 'GitHub Actions', runner_name: 'GitHub Actions ' + jobId,
      html_url: 'https://github.com/zryna/zryna/actions/runs/' + id + '/job/' + jobId,
      check_run_url: 'https://api.github.com' + prefix + '/check-runs/' + jobId,
      started_at: when(contracts ? '01' : '04'), completed_at: when(contracts ? '03' : '08'),
      steps: names.map((name, index) => ({ ...ok, name, number: index + 1,
        conclusion: skipped.includes(index + 1) ? 'skipped' : 'success',
        started_at: when('05'), completed_at: when('07') })),
    };
  }
  const list = {
    total_count: 4,
    jobs: [
      job('synthetic observer contracts (windows-2022)', 'windows-2022', buildSteps, 2, true),
      job('lifecycle', 'ubuntu-24.04', lifecycleSteps, 4, false, isCapture ? [9, 10, 12] : [6, 7, 8, 11]),
      job('observe', 'ubuntu-24.04', factsSteps, 3, false, [4]),
      job('synthetic observer contracts (ubuntu-24.04)', 'ubuntu-24.04', buildSteps, 1, true),
    ],
  };
  function artifact(stem, offset) {
    const artifactId = id * 100 + offset;
    return { id: artifactId, name: stem + '-' + source.commit + '-' + id + '-1', size_in_bytes: 1024,
      digest: 'sha256:' + 'c'.repeat(64), created_at: when('06'), expires_at: '2001-09-01T00:00:00Z', expired: false,
      archive_download_url: 'https://api.github.com' + prefix + '/actions/artifacts/' + artifactId + '/zip',
      workflow_run: { id, head_sha: source.commit, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id },
    };
  }
  const artifacts = { total_count: 2, artifacts: [artifact('native-host-facts', 1), artifact('lifecycle-' + mode, 2)] };
  const clock = verifyLifecycleRun(run, id, workflow.id, source, now);
  const validateJobs = (expected = mode) => verifyLifecycleJobs(run, clock, list, expected);
  return { run, clock, list, artifacts, lifecycle: list.jobs[1], validateJobs };
}

test('hosted acquisition rejects unsafe input before authenticated requests', async () => {
  assert.doesNotThrow(() => validateLifecycleSelection({ ...source, capture: 1, execute: 2 }));
  for (const value of [
    { tree: 'B'.repeat(40) }, { commit: 'main' }, { capture: 2 }, { execute: '2' },
    { capture: 0 }, { execute: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(acquireLifecycleRuns({ ...source, capture: 1, execute: 2, ...value }));
  }
});

test('source binding requires exact GitHub tree and canonical Git workflow blob', () => {
  const gitCommit = { sha: source.commit, tree: { sha: source.tree } };
  const blob = 'ce013625030ba8dba906f756967f9e9ca394464a';
  const contents = { path: workflowPath, type: 'file', encoding: 'base64', size: 6, content: 'aGVs\nbG8K\n',
    sha: blob, git_url: 'https://api.github.com' + prefix + '/git/blobs/' + blob };
  assert.equal(verifyLifecycleSource(source, gitCommit, workflow, contents), workflow.id);
  assert.throws(() => verifyLifecycleSource(source, { ...gitCommit, tree: { sha: source.commit } }, workflow, contents));
  assert.throws(() => verifyLifecycleSource(source, gitCommit, { ...workflow, path: 'other.yml' }, contents));
  assert.throws(() => verifyLifecycleSource(source, gitCommit, workflow, { ...contents, sha: source.commit }));
  assert.throws(() => verifyLifecycleSource(source, gitCommit, workflow, { ...contents, content: 'aGVsbG8K==' }));
});

test('run binding rejects reruns, crossed workflow or source, forks and wrong event', () => {
  const { run } = fixture('capture');
  for (const mutation of [{ run_attempt: 2 }, { workflow_id: 501 }, { id: 202 },
    { head_commit: { ...run.head_commit, tree_id: source.commit } },
    { repository: { ...repo, fork: true } }, { head_repository: { ...repo, id: 22 } },
    { event: 'push' }, { head_branch: 'other' }, { head_sha: source.tree }, { conclusion: 'failure' },
  ]) {
    assert.throws(() => verifyLifecycleRun({ ...run, ...mutation }, run.id, workflow.id, source, now));
  }
});

test('complete successful lane checks admit corresponding role only', () => {
  for (const mode of ['capture', 'execute']) {
    const { run, validateJobs, artifacts } = fixture(mode);
    const jobs = validateJobs();
    assert.equal(jobs.length, 4);
    assert.equal(jobs.find(row => row.job.name === 'lifecycle').upload.number, mode === 'capture' ? 11 : 12);
    assert.throws(() => validateJobs(mode === 'capture' ? 'execute' : 'capture'));
    assert.equal(selectLifecycleArtifact(run, jobs, artifacts, mode, now), artifacts.artifacts[1]);
  }
});

test('missing jobs, wrong hosts, duplicate jobs or role steps and skipped required steps reject', () => {
  const { list, lifecycle, validateJobs } = fixture('capture');
  list.total_count--;
  assert.throws(validateJobs);
  list.total_count++;
  lifecycle.labels = ['windows-2022'];
  assert.throws(validateJobs);
  lifecycle.labels = ['ubuntu-24.04'];
  const savedId = lifecycle.id;
  lifecycle.id = list.jobs[0].id;
  lifecycle.html_url = list.jobs[0].html_url;
  assert.throws(validateJobs, /unique lifecycle jobs/);
  lifecycle.id = savedId;
  lifecycle.html_url = 'https://github.com/zryna/zryna/actions/runs/101/job/' + savedId;
  lifecycle.steps[7].conclusion = 'skipped';
  assert.throws(validateJobs, /every required lifecycle step succeeded/);
  lifecycle.steps[7].conclusion = 'success';
  lifecycle.steps.push({ ...lifecycle.steps[7], number: 50 });
  assert.throws(validateJobs, /distinct lifecycle role steps/);
});

test('the check suite, app, source and canonical job address bind every check', () => {
  const { run, validateJobs } = fixture('capture');
  const row = validateJobs()[0];
  const { job, checkId } = row;
  const check = { ...ok, id: checkId, name: job.name, head_sha: source.commit,
    check_suite: { id: run.check_suite_id }, app: { id: 15368, slug: 'github-actions' },
    details_url: job.html_url, html_url: job.html_url };
  verifyLifecycleCheck(run, row, check);
  for (const mutation of [{ id: checkId + 1 }, { check_suite: { id: 999 } },
    { app: { id: 1, slug: 'github-actions' } }, { details_url: job.html_url + '0' }, { head_sha: source.tree },
  ]) {
    assert.throws(() => verifyLifecycleCheck(run, row, { ...check, ...mutation }));
  }
});

test('matching fresh archive detail rejects crossed run, expiry, timing, digest and roles', () => {
  const { run, artifacts, validateJobs } = fixture('capture');
  const jobs = validateJobs();
  const selected = selectLifecycleArtifact(run, jobs, artifacts, 'capture', now);
  verifyLifecycleArtifact(selected, structuredClone(selected));
  assert.throws(() => verifyLifecycleArtifact(selected, { ...selected, digest: 'sha256:' + 'a'.repeat(64) }));
  assert.throws(() => selectLifecycleArtifact(run, jobs, artifacts, 'execute', now));
  for (const mutation of [{ size_in_bytes: 768 * 1024 ** 2 + 1 }, { expired: true },
    { expires_at: '2001-08-01T01:59:59Z' }, { created_at: '2001-08-01T00:00:08Z' },
    { id: artifacts.artifacts[0].id }, { workflow_run: { ...selected.workflow_run, id: 202 } },
  ]) {
    const altered = { ...artifacts, artifacts: [artifacts.artifacts[0], { ...selected, ...mutation }] };
    assert.throws(() => selectLifecycleArtifact(run, jobs, altered, 'capture', now));
  }
});

test('capture and execution are ordered and disjoint across jobs, checks and artifacts', () => {
  const observations = ['capture', 'execute'].map(mode => {
    const { run, clock, validateJobs, artifacts } = fixture(mode);
    const jobs = validateJobs();
    return { run, clock, jobs, artifact: selectLifecycleArtifact(run, jobs, artifacts, mode, now) };
  });
  const [capture, execute] = observations;
  verifyLifecycleOrder(capture, execute);
  assert.throws(() => verifyLifecycleOrder(execute, capture));
  assert.throws(() => verifyLifecycleOrder(capture, { ...execute, artifact: capture.artifact }));
  assert.throws(() => verifyLifecycleOrder(capture, { ...execute, jobs: capture.jobs }));
});

function views(mode = 'execute') {
  const { run, list } = fixture(mode);
  const latest = structuredClone(run);
  latest.updated_at = run.updated_at.replace(':10Z', ':08Z');
  run.updated_at = run.updated_at.replace(':10Z', ':09Z');
  const read = () => lifecycleViews(run, latest, run.id, workflow.id, source, now);
  return { run, latest, list, read, collect: () => lifecycleWindow(read(), run, list, mode) };
}

test('run and attempt may differ by one tick anchored to the last completed job', () => {
  for (const mode of ['capture', 'execute']) {
    const { run, latest, collect } = views(mode);
    assert.equal(collect().clock.ended, Date.parse(run.updated_at));
    [run.updated_at, latest.updated_at] = [latest.updated_at, run.updated_at];
    assert.equal(collect().clock.ended, Date.parse(latest.updated_at));
    run.updated_at = latest.updated_at;
    assert.equal(collect().jobs.length, 4);
  }
});

test('a later timestamp never extends a job window or permits unanchored skew', () => {
  const { run, latest, list, collect } = views();
  run.updated_at = '2001-08-01T01:00:10Z';
  assert.throws(collect, /update discrepancy/);
  latest.updated_at = '2001-08-01T01:00:09Z';
  assert.throws(collect, /last completed job/);
  list.jobs[1].completed_at = run.updated_at;
  assert.throws(collect, /job within/);
});

test('both original endpoint clocks and the original suite must survive the transfer', () => {
  for (const mutate of [
    ({ run, latest }) => { [run.updated_at, latest.updated_at] = [latest.updated_at, run.updated_at]; },
    ({ run, latest }) => { latest.updated_at = run.updated_at; },
    ({ run, latest }) => { run.updated_at = latest.updated_at; },
    ({ run, latest }) => { run.check_suite_id = ++latest.check_suite_id; },
    ({ run, latest }) => { run.updated_at = latest.updated_at = '2001-08-01T01:00:10Z'; },
  ]) {
    const sample = views();
    const original = sample.read();
    mutate(sample);
    assert.throws(() => requireStableViews(original, sample.read()), /stable through/);
  }
});

test('no tolerance for different start times, identities, conclusions or attempts', () => {
  for (const change of [
    { created_at: '2001-08-01T01:00:01Z' }, { run_started_at: '2001-08-01T01:00:02Z' },
    { check_suite_id: 1 }, { run_attempt: 2 }, { head_sha: 'b'.repeat(40) },
    { status: 'in_progress' }, { conclusion: 'failure' }, { updated_at: '2001-08-01T01:00:08.1Z' },
  ]) {
    const { latest, collect } = views();
    Object.assign(latest, change);
    assert.throws(collect);
  }
});

test('execution must follow the later of the two capture updates', () => {
  const { run, collect, latest } = views('capture');
  const capture = { run, ...collect(), artifact: { id: 7 } };
  const other = views('execute');
  const execution = { run: other.run, ...other.collect(), artifact: { id: 8 } };
  execution.clock.created = Date.parse(latest.updated_at);
  assert.throws(() => verifyLifecycleOrder(capture, execution), /capture completes/);
  execution.clock.created = capture.clock.ended;
  verifyLifecycleOrder(capture, execution);
});
