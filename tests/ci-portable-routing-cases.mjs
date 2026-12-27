import assert from 'node:assert/strict';
import { parseDocument } from 'yaml';

const previous = "needs.route-contracts.outputs.distribution_release == 'true'";
const guard = prerequisite => "${{ !cancelled() && needs.route-contracts.result == 'success' && "
  + previous + " && needs." + prerequisite + ".result == 'success' }}";
const results = [
  '  portable-results:',
  '    name: portable verification results',
  '    needs: [route-contracts, m0, portable-setup, m6-installed-editor]',
  '    if: ' + guard('m0'),
  '    permissions: {}',
  '    runs-on: ubuntu-latest',
  '    timeout-minutes: 2',
  '    steps:',
  '      - env:',
  '          SETUP_RESULT: ${{ needs.portable-setup.result }}',
  '          EDITOR_RESULT: ${{ needs.m6-installed-editor.result }}',
  '        run: test "$SETUP_RESULT" = success && test "$EDITOR_RESULT" = success',
  '', '',
].join('\n');
const expected = parseDocument(results).toJS()['portable-results'];

// Validate the current route before restoring the exact historical workflow for older checks.
export function withoutPortableRouting(candidate) {
  if (!Object.hasOwn(candidate.jobs, 'm7-platform')) return candidate;
  const copy = structuredClone(candidate);
  assert.deepEqual(copy.jobs['portable-results'], expected);
  delete copy.jobs['portable-results'];
  for (const [id, prerequisite] of [['portable-setup', 'm0'], ['m6-installed-editor', 'portable-setup']]) {
    assert.equal(copy.jobs[id].if, guard(prerequisite));
    copy.jobs[id].if = previous;
  }
  return copy;
}

export function withoutPortableRoutingText(text) {
  assert(typeof text === 'string' && Buffer.byteLength(text) <= 512 * 1024);
  const doc = parseDocument(text, { uniqueKeys: true });
  assert.deepEqual(doc.errors, []);
  withoutPortableRouting(doc.toJS());
  assert.equal(text.split(results).length, 2);
  return text.replace(results, '').replace(guard('m0'), previous).replace(guard('portable-setup'), previous);
}
