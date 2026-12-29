import { loadDeclaredCoverage } from '../stability-gates/contract-coverage.mjs';

// Route through the reviewed inventory. Never run an owner string as a command.
export function contract(root, key) {
  const { rows, closureStatus } = loadDeclaredCoverage(root);
  const status = { closureStatus, proofQualified: false };
  const match = rows.find(row => row.id === key);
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
  if (Buffer.byteLength(JSON.stringify(page)) > 768) throw new Error('contract page exceeds budget');
  return page;
}
