import { loadDeclaredCoverage } from '../stability-gates/contract-coverage.mjs';

function inventory(root) {
  try {
    return loadDeclaredCoverage(root);
  } catch {
    throw new Error('reviewed contract inventory unavailable');
  }
}

// Keep the full path within each row so a page can be read independently.
function* leaves(path, value) {
  if (typeof value === 'string') {
    yield [path, value];
    return;
  }
  for (const [field, item] of Object.entries(value)) {
    yield* leaves(path + '.' + field, item);
  }
}

const fits = page => Buffer.byteLength(JSON.stringify(page)) + 1 <= 768;

function proofPage(status, row, offset) {
  if (!row || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('expected a reviewed rule ID and proof offset');
  }
  const items = [...leaves('inputs', row.fixture_or_proof_inputs),
    ...leaves('owners', row.existing_proof_owners)];
  if (offset >= items.length) throw new Error('unknown proof offset');
  const page = { ...status, id: row.id, offset, items: [], next: null };
  for (let i = offset; i < items.length; i++) {
    const next = i + 1 < items.length ? i + 1 : null;
    const results = [...page.items, items[i]];
    if (!fits({ ...page, items: results, next })) break;
    page.items = results;
    page.next = next;
  }
  if (!page.items.length) throw new Error('proof item exceeds budget');
  return page;
}

// Route through the reviewed inventory. Never run an owner string as a command.
export function contract(root, key, proof) {
  const { rows, closureStatus } = inventory(root);
  const status = { closureStatus, proofQualified: false };
  const match = rows.find(row => row.id === key);
  if (proof !== undefined) return proofPage(status, match, proof);
  let page;
  if (match) {
    page = { ...status, id: key, proposedRule: match.migration_rule_to_freeze,
      docs: match.authority_files, owners: match.existing_proof_owners.map(item => item.owner) };
  } else {
    const ids = rows.filter(row => key === undefined || row.authority_files.includes(key)
      || row.fixture_or_proof_inputs.includes(key)
      || row.existing_proof_owners.some(item => item.owner === key)).map(row => row.id);
    if (!ids.length) throw new Error('unknown contract or exact inventory path');
    page = { ...status, ids };
  }
  if (!fits(page)) throw new Error('contract page exceeds budget');
  return page;
}
