import { execFileSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { commit } from '../structure/repository.mjs';

const repository = 'zryna/zryna';
const workflow = '.github/workflows/ci.yml';
const statuses = new Set(['queued', 'waiting', 'pending', 'in_progress', 'requested', 'completed']);

export function fetchRun(id, timeout) {
  const args = ['api', '--hostname', 'github.com', 'repos/' + repository + '/actions/runs/' + id];
  const data = execFileSync('gh', args, {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout, windowsHide: true,
    maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  return JSON.parse(data);
}

export function describe(run, id, sha) {
  if (!['pull_request', 'workflow_dispatch'].includes(run.event)
      || run.id !== id || run.repository?.full_name !== repository || run.path !== workflow
      || run.head_sha !== sha || !statuses.has(run.status)
      || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
    throw new Error('wrong run, workflow, repository or revision');
  }
  const done = run.status === 'completed';
  if (done ? !run.conclusion : run.conclusion !== null) throw new Error('inconsistent run status');
  return { id, sha, event: run.event, attempt: run.run_attempt, status: run.status, conclusion: run.conclusion,
    url: 'https://github.com/' + repository + '/actions/runs/' + id };
}

// Only this local process waits. Never dispatch, restart or cancel a hosted job.
export async function observe(root, id, { sha, attempt, wait = 0 }, {
  read = fetchRun, sleep = pause, now = () => performance.now(),
} = {}) {
  const expected = sha ?? commit(root, 'HEAD');
  const deadline = now() + wait * 1000;
  let last;
  let failures = 0;
  const reserve = Math.min(5000, wait * 250);
  do {
    let run;
    const timeout = wait ? Math.max(1, Math.min(20_000, Math.floor(deadline - now()))) : 20_000;
    try {
      run = await read(id, timeout);
    } catch {
      if (!wait || ++failures > 2) throw new Error('CI status unavailable, check access and run ID');
    }
    if (run) {
      failures = 0;
      const current = describe(run, id, expected);
      if ((attempt && current.attempt !== attempt) || (last && current.attempt < last.attempt)) {
        throw new Error('unexpected run attempt');
      }
      last = current;
      if (last.status === 'completed') return { ...last, exit: last.conclusion === 'success' ? 0 : 1 };
      if (!wait) return { ...last, exit: 3 };
    }
    const left = deadline - now();
    if (left <= reserve) break;
    await sleep(Math.min(left - reserve, 60_000));
  } while (now() < deadline);
  return { ...last, id, sha: expected, timedOut: true, exit: 124 };
}
