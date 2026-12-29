import { fork } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { context } from './context.mjs';
import { inputRevision, program, snapshot, sourcePath } from './evaluation-project.mjs';
import { semantic } from './semantic.mjs';
import { digest, workspace } from './workspace.mjs';

function pathsFrom(page, task, mode) {
  if (mode === 'lexical') return page.items.map(row => row.path);
  const caller = page.items?.find(row => row.kind === 'function' &&
    row.path === sourcePath(task.entry) && row.name === task.caller);
  return (caller?.calls ?? [])
    .filter(symbol => symbol.endsWith('::' + task.symbol))
    .map(symbol => symbol.slice(0, symbol.lastIndexOf('::')));
}

function collect({ root, task, mode, binary, tokens, attempt, rejected }) {
  const start = performance.now();
  const project = workspace(root);
  const revision = inputRevision(snapshot(root, task.files));
  let page;
  let problem = null;
  try {
    page = mode === 'lexical'
      ? context(project, task.symbol, { scope: program, evidence: true, tokens })
      : semantic(project, { entry: sourcePath(task.entry), symbol: task.caller, binary, tokens });
    problem = page.reason ?? null;
  } catch {
    problem = 'context-error';
  }
  const wire = page && JSON.stringify(page) + '\n';
  const bytes = wire ? Buffer.byteLength(wire) : null;
  const estimatedTokens = bytes === null ? null : Math.ceil(bytes / 3);
  if (estimatedTokens > tokens) problem = 'context-budget';
  const usable = task.candidates.filter(file => !rejected.includes(file));
  const paths = page && !problem ? pathsFrom(page, task, mode) : [];
  const file = paths.map(path => usable.find(candidate => path === sourcePath(candidate)))
    .find(Boolean) ?? (attempt > 1 ? usable[0] : undefined);
  const canPropose = file && problem !== 'context-budget';
  return {
    context: {
      bytes, estimatedTokens, sha256: wire ? digest(wire) : null, reason: problem,
      continued: page ? Boolean(page.next) : null,
      elapsedMs: performance.now() - start, workerPeakRssKiB: process.resourceUsage().maxRSS || null,
    },
    proposal: canPropose ? { file, revision } : null,
  };
}

const self = pathToFileURL(process.argv[1] ?? '').href;
if (self === import.meta.url && process.send) {
  process.once('message', request => {
    process.once('message', () => process.disconnect());
    try {
      process.send(collect(request));
    } catch {
      process.send({ context: null, proposal: null });
    }
  });
}

export function gather(request, { interrupt = false, signal } = {}) {
  return new Promise(resolve => {
    const child = fork(new URL(import.meta.url), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, signal,
    });
    let answer;
    let problem;
    const timer = setTimeout(() => {
      problem = 'context-timeout';
      child.kill();
    }, 45_000);
    child.on('error', () => { problem = signal?.aborted ? 'interrupted' : 'context-execution'; });
    child.on('message', result => {
      answer = result;
      if (interrupt) child.kill();
      else child.send('received');
    });
    child.once('close', (exit, childSignal) => {
      clearTimeout(timer);
      resolve({
        context: answer?.context ?? null,
        proposal: exit === 0 && !problem ? answer?.proposal ?? null : null,
        failure: problem ?? (childSignal ? 'interrupted' : exit === 0 ? null : 'context-execution'),
      });
    });
    child.send(request);
  });
}
