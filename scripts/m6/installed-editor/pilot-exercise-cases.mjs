import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import pilot from './pilot.cjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const samples = {
  'main.zry': 'export function add(x:i32,y:i32):i32{return x+y;}\nexport function double(x:i32):i32{return x+x;}\n',
  'control-flow.zry': 'export function accumulate(enabled:bool,count:i32):i32{if(enabled){return count+count;}return -count-count;}\n',
};
const formatted = {
  'main.zry': 'export function add(x: i32, y: i32): i32 {\n  return x + y;\n}\nexport function double(x: i32): i32 {\n  return x + x;\n}\n',
  'control-flow.zry': samples['control-flow.zry'].replace('if(enabled)', 'if (enabled)'),
};
const expected = [
  ['i32-v1', 'add', 'javascript', [['i32', '13'], ['i32', '-4']], 9],
  ['i32-v1', 'double', 'webassembly', [['i32', '13']], 26],
  ['control-flow-v1', 'accumulate', 'javascript', [['bool', 'true'], ['i32', '5']], 10],
  ['control-flow-v1', 'accumulate', 'webassembly', [['bool', 'false'], ['i32', '3']], -6],
].map(([profile, name, target, args, value]) => ({
  selection: { profile, name, target, args: args.map(([type, value]) => ({ type, value })) },
  results: [{ target, outcome: { kind: 'returned', type: 'i32', value } }],
}));

class Range {
  constructor(start, end) { this.start = start; this.end = end; }
}

function simulatedEditor(workspace, fault) {
  const documents = [], runs = [], waiting = [];
  let profile = 'data-ownership-v1', undoText, undos = 0;
  const window = {
    async showTextDocument(document) {
      this.activeTextEditor = { document, async edit(makeEdit) {
        undoText = document.getText();
        makeEdit({ replace(range, value) {
          document.change(undoText.slice(0, range.start) + value + undoText.slice(range.end));
        } });
        return true;
      } };
      return this.activeTextEditor;
    },
  };
  const vscode = {
    Range, Uri: { file: fsPath => ({ fsPath }) }, window,
    workspace: {
      isTrusted: true,
      async openTextDocument(uri) {
        assert.equal(uri.fsPath, join(workspace, 'pilot', basename(uri.fsPath)));
        let text = await readFile(uri.fsPath, 'utf8');
        const document = { uri, languageId: 'zryna', version: 1, isDirty: false,
          getText: range => range ? text.slice(range.start, range.end) : text,
          positionAt: offset => offset,
          change(value) { text = value; this.version++; this.isDirty = true; },
        };
        documents.push(document);
        return document;
      },
    },
    languages: { getDiagnostics(uri) {
      const document = window.activeTextEditor.document;
      assert.equal(uri, document.uri);
      const start = document.getText().indexOf('missing');
      const stale = fault === 'stale diagnostic' && undos > 0;
      const offset = Math.max(start, 0);
      return start < 0 && !stale ? [] : [{ code: 'ZRYNA-M1006', range: new Range(offset, offset + 7) }];
    } },
    commands: { async executeCommand(name, input, position) {
      if (name === 'zryna.selectEditorProfile') {
        profile = input;
      } else if (name === 'zryna.run') {
        const { document } = window.activeTextEditor;
        const next = expected[runs.length];
        assert.deepEqual(input, next.selection);
        assert.equal(profile, input.profile);
        assert.equal(document.isDirty, false);
        assert.equal(await readFile(document.uri.fsPath, 'utf8'), document.getText());
        runs.push(input);
        const results = structuredClone(next.results);
        if (fault === 'wrong result') results[0].outcome.value++;
        return { selection: { ...input, resultType: 'i32' }, results, hash: sha(document.getText()),
          target: input.target, project: join(workspace, 'run-' + runs.length) };
      } else if (name === 'vscode.executeDefinitionProvider') {
        const { document } = window.activeTextEditor;
        assert.equal(input, document.uri);
        assert.equal(position, document.getText().indexOf('x + y') + 4);
        const y = document.getText().indexOf('y: i32');
        return fault === 'no response' ? [] : [{ uri: input, range: new Range(y, y + 1) }];
      } else if (name === 'vscode.executeFormatDocumentProvider') {
        assert.equal(input, window.activeTextEditor.document.uri);
        assert.match(window.activeTextEditor.document.getText(), /x \+ missing/);
        return fault === 'invalid format edits' ? [{}] : [];
      } else {
        assert.equal(name, 'undo');
        const { document } = window.activeTextEditor;
        document.change(undoText);
        document.isDirty = false;
        undos++;
      }
    } },
  };
  return { vscode, documents, runs, waiting, get undos() { return undos; }, helpers: {
    async format(document) {
      const name = basename(document.uri.fsPath);
      assert.equal(profile, name === 'main.zry' ? 'i32-v1' : 'control-flow-v1');
      assert.equal(document.getText(), samples[name]);
      const saved = formatted[name];
      document.change(saved);
      if (fault !== 'stale save') await writeFile(document.uri.fsPath, saved);
      document.isDirty = fault === 'dirty save';
      return saved;
    },
    async until(check, description) {
      waiting.push(description);
      assert(await check(), description);
    },
  } };
}

async function fixture(t, fault) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'm6-pilot-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const setup = join(root, 'setup'), workspace = join(root, 'workspace');
  const examples = join(setup, 'examples'), manifestPath = join(setup, 'setup.json');
  await mkdir(workspace);
  await mkdir(examples, { recursive: true });
  const files = [];
  for (const [name, source] of Object.entries(samples)) {
    await writeFile(join(examples, name), source);
    files.push({ path: 'examples/' + name, size: Buffer.byteLength(source), sha256: sha(source) });
  }
  const manifest = JSON.stringify({ files });
  await writeFile(manifestPath, manifest);
  const config = { setup, workspace, digest: sha(manifest) };
  const state = simulatedEditor(workspace, fault);
  const entries = async path => (await readdir(path)).sort();
  const installation = () => Promise.all([entries(setup), entries(examples), readFile(manifestPath),
    ...Object.keys(samples).map(name => readFile(join(examples, name)))]);
  return { config, examples, manifestPath, state, async run() {
    const before = await installation();
    try { return await pilot.exercise(state.vscode, config, state.helpers); }
    finally { assert.deepEqual(await installation(), before, 'installation must remain untouched'); }
  } };
}

test('pilot exercise reports four fixed saved runs and recovers the scalar document', async t => {
  const f = await fixture(t);
  const result = await f.run();
  assert.deepEqual(result.runs.map(({ selection, results }) => ({ selection, results })), expected);
  assert.deepEqual(result.documents, Object.keys(samples).map(name => ({
    name, original: sha(samples[name]), saved: sha(formatted[name]),
  })));
  assert.equal(result.diagnostic, 'ZRYNA-M1006');
  assert.equal(result.recovered, true);
  assert.equal(f.state.undos, 1);
  assert.deepEqual(f.state.waiting, [
    'formatted main.zry', 'missing identifier', 'undo of invalid edit', 'undo and diagnostic recovery', 'formatted control-flow.zry',
  ]);
  assert(f.state.documents.every(document => !document.isDirty));
});

test('setup manifest and source hash mismatches reject before opening a document', async t => {
  const manifest = await fixture(t);
  await writeFile(manifest.manifestPath, await readFile(manifest.manifestPath, 'utf8') + '\n');
  await assert.rejects(manifest.run(), { code: 'ERR_ASSERTION' });
  assert.deepEqual(await readdir(manifest.config.workspace), []);
  const sample = await fixture(t);
  await writeFile(join(sample.examples, 'main.zry'), samples['main.zry'].replace('x+y', 'x-y'));
  await assert.rejects(sample.run(), { code: 'ERR_ASSERTION' });
  assert.deepEqual(await readdir(join(sample.config.workspace, 'pilot')), []);
  assert.equal(sample.state.documents.length, 0);
});

for (const [fault, runCount] of [['dirty save', 0], ['stale save', 0], ['wrong result', 1]]) {
  test('pilot exercise rejects a ' + fault, async t => {
    const f = await fixture(t, fault);
    await assert.rejects(f.run(), { code: 'ERR_ASSERTION' });
    assert.equal(f.state.runs.length, runCount);
    assert.equal(f.state.documents.length, 1);
  });
}

test('invalid formatting edits fail the exercise but still undo the dirty edit', async t => {
  const f = await fixture(t, 'invalid format edits');
  await assert.rejects(f.run(), { code: 'ERR_ASSERTION' });
  assert.equal(f.state.undos, 1);
  assert.equal(f.state.documents[0].getText(), formatted['main.zry']);
  assert.equal(f.state.runs.length, 2);
});

test('undo without diagnostic recovery fails the exercise', async t => {
  const f = await fixture(t, 'stale diagnostic');
  await assert.rejects(f.run(), /undo and diagnostic recovery/);
  assert.equal(f.state.undos, 1);
  assert.equal(f.state.runs.length, 2);
});

test('cleared diagnostics without a restored definition do not prove recovery', async t => {
  const f = await fixture(t, 'no response');
  await assert.rejects(f.run(), /restored definition/);
  assert.equal(f.state.runs.length, 2);
});

test('an expired budget skips the exercise and a pending command releases the quit path', async () => {
  let started = false;
  const attempt = () => { started = true; return new Promise(() => {}); };
  assert.deepEqual(await pilot.withinBudget(Date.now() - 1, attempt), { failed: true });
  assert.equal(started, false);
  assert.deepEqual(await pilot.withinBudget(Date.now() + 100, attempt), { failed: true });
  assert.equal(started, true);
});
