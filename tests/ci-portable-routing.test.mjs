import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseDocument } from 'yaml';
import { classifyWorkflowPaths } from '../scripts/classify-workflow-paths.mjs';

const source = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const document = parseDocument(source, { uniqueKeys: true });
assert.deepEqual(document.errors, []);
const { jobs } = document.toJS();
const selected = classifyWorkflowPaths(['editors/vscode-zryna/src/connection.cjs']);
const unrelated = classifyWorkflowPaths(['README.md']);
const full = classifyWorkflowPaths([], { full: true });

// Interpret only the conjunctions used by these three jobs. Reject implicit success gating.
function runs(id, route, results, cancelled = false) {
  const condition = jobs[id].if;
  assert.match(condition, /^\$\{\{ !cancelled\(\) && .+ \}\}$/u);
  const checks = condition.slice(4, -3).split(' && ').map(term => {
    if (term === '!cancelled()') return !cancelled;
    if (term === "needs.route-contracts.outputs.distribution_release == 'true'") {
      return route.distribution_release === true;
    }
    const match = /^needs\.([a-z0-9-]+)\.result == 'success'$/u.exec(term);
    assert(match, term);
    assert(jobs[id].needs.includes(match[1]));
    return results[match[1]] === 'success';
  });
  return checks.every(Boolean);
}

test('portable verification follows the distribution selection even with a skipped provider', () => {
  assert.equal(selected.distribution_release, true);
  assert.equal(selected.provider_v4, false);
  assert.equal(full.provider_v4, true);
  assert.equal(unrelated.distribution_release, false);
  const passed = { 'route-contracts': 'success', m0: 'success', 'portable-setup': 'success' };
  for (const id of ['portable-setup', 'm6-installed-editor', 'portable-results']) {
    for (const route of [selected, full]) {
      assert(runs(id, route, passed));
      assert(!runs(id, route, passed, true));
      for (const result of ['failure', 'skipped', 'cancelled', undefined]) {
        assert(!runs(id, route, { ...passed, 'route-contracts': result }));
        if (id !== 'm6-installed-editor') assert(!runs(id, route, { ...passed, m0: result }));
        if (id === 'm6-installed-editor') assert(!runs(id, route, { ...passed, 'portable-setup': result }));
      }
    }
    assert(!runs(id, unrelated, passed));
    assert(!runs(id, {}, passed));
  }
});

test('the result check runs even when either selected reusable job never ran', () => {
  const job = jobs['portable-results'];
  assert.deepEqual(job.needs, ['route-contracts', 'm0', 'portable-setup', 'm6-installed-editor']);
  assert.deepEqual(job.steps, [{
    env: {
      SETUP_RESULT: '${{ needs.portable-setup.result }}',
      EDITOR_RESULT: '${{ needs.m6-installed-editor.result }}',
    },
    run: 'test "$SETUP_RESULT" = success && test "$EDITOR_RESULT" = success',
  }]);
  for (const setup of ['success', 'failure', 'skipped', 'cancelled', undefined]) {
    for (const editor of ['success', 'failure', 'skipped', 'cancelled', undefined]) {
      assert(runs('portable-results', selected, {
        'route-contracts': 'success', m0: 'success', 'portable-setup': setup, 'm6-installed-editor': editor,
      }));
    }
  }
});
