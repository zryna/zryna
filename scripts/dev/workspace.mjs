import { createHash } from 'node:crypto';
import { git, readSafeBytes, source } from '../structure/repository.mjs';
import { portablePath } from '../structure/policy.mjs';
import { classifyWorkflowPaths } from '../classify-workflow-paths.mjs';

const registry = 'zryna.workspace.json';
const decoder = new TextDecoder('utf-8', { fatal: true });
const maxFiles = 50_000;
const roots = /^(?:apps|crates|adapters|runtime|editors|examples|scripts|tests|docs|spec)\//;
const component = /^[a-z][a-z0-9-]{0,95}$/;

export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function paths(root, args) {
  const output = git(root, args);
  const names = output.split('\0');
  if (names.pop() !== '' || names.length > maxFiles) throw new Error('invalid or oversized path list');
  return names.map(portablePath);
}

export function graph(text) {
  const { members, version } = JSON.parse(text);
  if (version !== 1 || !Array.isArray(members) || !members.length || members.length > 256) {
    throw new Error('invalid workspace registry');
  }
  const nodes = new Map();
  for (const { id, root, dependencies } of members) {
    if (typeof id !== 'string' || !component.test(id) || nodes.has(id)
        || !['apps/' + id, 'crates/' + id].includes(root)
        || !Array.isArray(dependencies) || new Set(dependencies).size !== dependencies.length) {
      throw new Error('invalid workspace member');
    }
    nodes.set(id, { root, uses: [...dependencies].sort(), usedBy: [] });
  }
  const visiting = new Set();
  const done = new Set();
  function visit(id) {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new Error('cyclic workspace edge');
    visiting.add(id);
    for (const next of nodes.get(id).uses) {
      if (!nodes.has(next)) throw new Error('unknown workspace edge');
      nodes.get(next).usedBy.push(id);
      visit(next);
    }
    visiting.delete(id);
    done.add(id);
  }
  for (const id of nodes.keys()) visit(id);
  for (const node of nodes.values()) node.usedBy.sort();
  return nodes;
}

export function workspace(root) {
  const raw = readSafeBytes(root, registry);
  return { root, nodes: graph(decoder.decode(raw)), registryHash: digest(raw) };
}

export function owner(nodes, path) {
  const [area, name] = path.split('/');
  return nodes.get(name)?.root === area + '/' + name ? name : null;
}

// Only tracked development inputs. Inspect current bytes, including unstaged edits.
export function sources({ root, nodes, registryHash }, scope, accept) {
  const prefix = scope && !nodes.has(scope) ? portablePath(scope) + '/' : null;
  if (prefix && !roots.test(prefix)) throw new Error('unknown scope');
  const names = paths(root, ['ls-files', '-z', '--cached']);
  if (prefix && !names.some(path => path.startsWith(prefix))) throw new Error('unknown directory');
  if (new Set(names).size !== names.length) throw new Error('resolve index conflicts before querying');
  const hash = createHash('sha256').update(registryHash);
  let total = 0;
  for (const path of names) {
    if (!roots.test(path) || !(source(path) || /\.(?:zry|md|wit)$/.test(path))) continue;
    const id = owner(nodes, path);
    if (prefix ? !path.startsWith(prefix) : scope && scope !== id) continue;
    const raw = readSafeBytes(root, path, true);
    if (raw === undefined) continue;
    total += raw.length;
    if (total > 64 * 1024 * 1024) throw new Error('source budget exceeded');
    const sha = digest(raw);
    hash.update(path).update('\0').update(sha);
    accept({ path, id, text: decoder.decode(raw), sha });
  }
  return hash.digest('hex');
}

export function affected(nodes, ids) {
  const seen = new Set(ids);
  for (const id of seen) {
    if (!nodes.has(id)) throw new Error('unknown component');
    for (const dependent of nodes.get(id).usedBy) seen.add(dependent);
  }
  return [...seen].sort();
}

export function impact({ root, nodes }, selector, base) {
  if (selector && base) throw new Error('select a path, a member or a comparison base');
  if (base && !/^[a-f0-9]{40}$/.test(base)) throw new Error('expected full base commit');
  const member = nodes.get(selector);
  const diff = ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z'];
  const files = selector ? [member?.root ?? portablePath(selector)] : [...new Set([
    ...paths(root, [...diff, '--cached', base ?? 'HEAD', '--']),
    ...paths(root, [...diff, '--']),
    ...paths(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ])];
  const direct = new Set();
  let unknown = false;
  for (const file of files) {
    const id = owner(nodes, file);
    if (id) direct.add(id);
    else unknown = true;
  }
  const impacted = affected(nodes, direct);
  const routing = classifyWorkflowPaths(files, { full: Boolean(member) });
  return {
    files: files.length, owners: [...direct].sort(), affected: impacted,
    lanes: Object.keys(routing).filter(key => routing[key]),
    coverage: unknown || !direct.size ? 'unresolved' : 'declared-members',
    suggested: unknown || !direct.size ? ['node scripts/dev.mjs check all']
      : [...direct].sort().map(id => 'node scripts/dev.mjs check ' + id),
    required: ['preflight', 'm0', 'applicable hosted checks'],
  };
}
