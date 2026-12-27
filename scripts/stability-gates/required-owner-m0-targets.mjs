import assert from 'node:assert/strict';
import { replayTarget } from './required-owner-rust.mjs';

const workerMessage = 'frontend worker process contract passed';
const childName = 'restricted_browser::daemon::kernel::proc_scan::tests::actual_unreaped_child_remains_visible_until_wait_reaps_it';
const running = /^running [0-9]+ tests?$/u;
const footer = /^test result:/u;

function cargoTarget(line, windows) {
  const doc = /^ +Doc-tests ([a-zA-Z0-9_]+)$/u.exec(line);
  if (doc) return { key: 'doc:' + doc[1], kind: 'doc', stem: doc[1] };
  const run = /^ +Running (unittests )?([^ ()]+\.rs) \((.+)\)$/u.exec(line);
  assert(run, 'complete Cargo target header');
  const source = windows ? run[2].replaceAll('\\', '/') : run[2];
  const executable = windows ? run[3].replaceAll('\\', '/') : run[3];
  assert(/^(?:src|tests)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.rs$/u.test(source), 'portable Cargo source target');
  const artifact = /(?:^|\/)deps\/([a-zA-Z0-9_-]+)-([a-f0-9]{16})(\.exe)?$/u.exec(executable);
  assert(artifact && Boolean(artifact[3]) === windows, 'Cargo test binary for the selected host');
  return { key: artifact[1] + '-' + artifact[2], kind: run[1] ? 'unit' : 'integration',
    stem: artifact[1], source };
}

function splitTargets(output, windows) {
  const suites = [], keys = new Set();
  let current;
  for (const line of output.split('\n')) {
    if (/^[ \t]*(?:Running |Doc-tests\b)/u.test(line)) {
      const target = cargoTarget(line, windows);
      assert(!keys.has(target.key), 'duplicate Cargo target');
      assert(current?.kind !== 'doc' || target.kind === 'doc', 'Cargo test binaries must precede doc tests');
      keys.add(target.key);
      current = { ...target, lines: [] };
      suites.push(current);
    } else {
      assert(!/^[ \t]+(?:running |test |test result:)/u.test(line), 'indented Rust accounting');
      if (current) current.lines.push(line);
      else assert(!/^(?:running |test |test result:)/u.test(line), 'Rust accounting precedes its Cargo target');
    }
  }
  assert(suites.some(suite => suite.kind === 'doc'), 'complete Cargo default test output includes doc test targets');
  return suites;
}

function rustdocSuites(lines) {
  const counts = [], names = new Set();
  let block;
  for (const [offset, line] of lines.entries()) {
    if (!line) continue;
    if (!block) {
      if (/^all doctests ran in \d+(?:\.\d+)?s; merged doctests compilation took \d+(?:\.\d+)?s$/u.test(line)) {
        assert(counts.length && lines.slice(offset + 1).every(next => !next), 'final doc test timing line');
        break;
      }
      assert(running.test(line), 'doc test block must start with its running count');
      block = [line];
    } else if (footer.test(line)) {
      const result = replayTarget([...block, line].join('\n'));
      assert.equal(result.counts.filtered, 0, 'default doc tests must be unfiltered');
      assert.equal(result.counts.ignored, 0, 'unexpected ignored doc test');
      counts.push(result.counts);
      block = undefined;
    } else {
      const row = /^test ((?:apps|crates)[/\\][^\n]+\.rs - (?:.+ )?\(line [1-9][0-9]*\)(?: - compile fail)?) \.\.\. (ok|FAILED|ignored(?:, [^\n]*)?)$/u.exec(line);
      assert(row && !names.has(row[1]), 'unique complete doc test row');
      names.add(row[1]);
      block.push('test doc::case' + names.size + ' ... ' + row[2]);
    }
  }
  assert(!block && counts.length, 'complete Cargo doc test results');
  return counts.reduce((total, value) => total + value.passed, 0);
}

function libtest(suite, windows) {
  const { lines } = suite;
  const starts = lines.flatMap((line, index) => running.test(line) ? [index] : []);
  let child;
  let chosen = lines;
  if (starts.length > 1) {
    assert(!windows && suite.kind === 'unit' && suite.stem === 'zryna_driver' &&
      suite.source === 'src/lib.rs' && starts.length === 2, 'unexpected nested Rust test process');
    const begin = starts[1];
    const end = lines.findIndex((line, index) => index > begin && footer.test(line));
    assert(end > begin, 'complete nested Linux driver test result');
    // Other parent tests can finish while this child shares the output stream.
    // Its own parent row is emitted only after the child process has exited.
    const pass = 'test ' + childName + ' ... ok';
    const row = lines.indexOf(pass);
    assert(row > begin && row < end && lines.indexOf(pass, row + 1) > end,
      'exact nested Linux driver test followed by its parent result');
    child = replayTarget([lines[begin], lines[row], lines[end]].join('\n'));
    assert(child.counts.filtered > 0, 'nested driver child must be a selected test');
    chosen = lines.filter((_, index) => index !== begin && index !== row && index !== end);
  }
  const transcript = chosen.join('\n').replace(
    /^(test [A-Za-z0-9_:]+) - should panic( \.\.\. (?:ok|FAILED))$/gmu, '$1$2',
  );
  const result = replayTarget(transcript);
  assert.equal(result.counts.filtered, 0, 'default Cargo tests must be unfiltered');
  if (child) {
    assert(result.rows.some(row => row.name === childName && row.outcome === 'ok'), 'nested driver test has a passing outer row');
    assert.equal(child.counts.filtered, result.rows.length - 1, 'nested driver selector matches its parent target');
  }
  return { ...result, nested: Number(Boolean(child)) };
}

export function replayM0RustTargets(output, windows) {
  return splitTargets(output, windows).map(suite => {
    const { lines, ...target } = suite;
    if (suite.kind === 'doc') {
      return { ...target, passed: rustdocSuites(lines), ignored: [], nested: 0 };
    }
    if (suite.kind === 'integration' && suite.stem === 'worker_process' && suite.source === 'tests/worker_process.rs') {
      assert.equal(lines.join('\n').trim(), workerMessage, 'exact non-libtest worker process result');
      return { ...target, passed: 0, ignored: [], nested: 0 };
    }
    const { counts, rows, nested } = libtest(suite, windows);
    const ignored = rows.filter(row => row.outcome === 'ignored').map(row => row.name);
    return { ...target, passed: counts.passed, ignored, nested };
  });
}
