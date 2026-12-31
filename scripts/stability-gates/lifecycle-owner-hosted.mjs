import assert from 'node:assert/strict';
import { sha256 } from './input.mjs';
import { github } from '../m6/compiler-release/github.mjs';
import { downloadPublicationArchive } from '../m4/retain-publication.mjs';
import {
  prefix, repository, workflowPath, selectLifecycleArtifact, validateLifecycleSelection,
  verifyLifecycleArtifact, verifyLifecycleCheck, verifyLifecycleJobs, verifyLifecycleOrder,
  verifyLifecycleRun, verifyLifecycleSource,
} from './lifecycle-owner-platform.mjs';

export function lifecycleViews(run, latest, id, workflowId, source, now) {
  const attempt = verifyLifecycleRun(run, id, workflowId, source, now);
  const current = verifyLifecycleRun(latest, id, workflowId, source, now);
  assert(attempt.created === current.created && attempt.started === current.started,
    'same lifecycle creation and start');
  assert.equal(latest.check_suite_id, run.check_suite_id, 'same current lifecycle check suite');
  assert(Math.abs(attempt.ended - current.ended) <= 1000, 'bounded lifecycle update discrepancy');
  return { attempt, current, suite: run.check_suite_id };
}

export function lifecycleWindow({ attempt, current }, run, jobList, mode) {
  // A job must fit both API views. The next run must wait for both views to finish.
  const earlier = Math.min(attempt.ended, current.ended);
  const jobs = verifyLifecycleJobs(run, { ...attempt, ended: earlier }, jobList, mode);
  if (attempt.ended !== current.ended) {
    assert.equal(Math.max(...jobs.map(row => row.ended)), earlier,
      'the earlier update must coincide with the last completed job');
  }
  return { jobs, clock: { ...attempt, ended: Math.max(attempt.ended, current.ended) } };
}

export function requireStableViews(before, after) {
  assert.deepEqual(after, before, 'both lifecycle views stable through archive acquisition');
}

export async function acquireLifecycleRuns({ commit, tree, capture, execute }) {
  const source = { commit, tree };
  validateLifecycleSelection({ ...source, capture, execute });
  const { request } = github();
  const [gitCommit, workflow, contents] = await Promise.all([
    request(prefix + '/git/commits/' + commit),
    request(prefix + '/actions/workflows/native-host-facts.yml'),
    request(prefix + '/contents/' + workflowPath + '?ref=' + commit),
  ]);
  const workflowId = verifyLifecycleSource(source, gitCommit, workflow, contents);
  assert.equal(sha256(Buffer.from(contents.content, 'base64')),
    '4344382bcb99627a84299cf2831d62e9c9e65865e38f58b387f3561af4df73f3', 'reviewed workflow bytes');
  const now = Date.now();

  async function observe(id, mode) {
    const path = prefix + '/actions/runs/' + id;
    const attempt = path + '/attempts/1';
    const [run, latest, jobList, artifactList] = await Promise.all([
      request(attempt),
      request(path),
      request(attempt + '/jobs?per_page=100'),
      request(path + '/artifacts?per_page=100'),
    ]);
    const views = lifecycleViews(run, latest, id, workflowId, source, now);
    const { jobs, clock } = lifecycleWindow(views, run, jobList, mode);
    const listed = selectLifecycleArtifact(run, jobs, artifactList, mode, now);
    const [artifact, checks] = await Promise.all([
      request(prefix + '/actions/artifacts/' + listed.id),
      Promise.all(jobs.map(row => request(prefix + '/check-runs/' + row.checkId))),
    ]);
    verifyLifecycleArtifact(listed, artifact);
    jobs.forEach((row, i) => verifyLifecycleCheck(run, row, checks[i]));
    const index = jobs.findIndex(row => row.job.name === 'lifecycle');
    return { path, clock, views, run, job: jobs[index].job, artifact, check: checks[index], jobs };
  }

  const [first, second] = await Promise.all([observe(capture, 'capture'), observe(execute, 'execute')]);
  verifyLifecycleOrder(first, second);

  const transfer = ({ artifact }) => downloadPublicationArchive(repository, {
    id: artifact.id, bytes: artifact.size_in_bytes, sha256: artifact.digest.slice(7),
  });
  const captureZip = await transfer(first);
  const executeZip = await transfer(second);

  async function finish({ path, views, run, job, artifact, check }, zip) {
    const [attempt, latest, current] = await Promise.all([
      request(path + '/attempts/1'), request(path), request(prefix + '/actions/artifacts/' + artifact.id),
    ]);
    verifyLifecycleArtifact(artifact, current);
    requireStableViews(views, lifecycleViews(attempt, latest, run.id, workflowId, source, Date.now()));
    assert(Date.parse(artifact.expires_at) > Date.now(), 'lifecycle archive remains unexpired');
    return { zip, run, job, artifact, check };
  }

  const [retainedCapture, retainedExecution] = await Promise.all([finish(first, captureZip), finish(second, executeZip)]);
  return { capture: retainedCapture, execute: retainedExecution };
}
