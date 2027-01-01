'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { basename, join } = require('node:path');

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const i32 = value => ({ type: 'i32', value: String(value) });
const bool = value => ({ type: 'bool', value: String(value) });
const cases = [
  ['i32-v1', 'add', 'javascript', [i32(13), i32(-4)], 9],
  ['i32-v1', 'double', 'webassembly', [i32(13)], 26],
  ['control-flow-v1', 'accumulate', 'javascript', [bool(true), i32(5)], 10],
  ['control-flow-v1', 'accumulate', 'webassembly', [bool(false), i32(3)], -6],
].map(([profile, name, target, args, value]) => ({
  selection: { profile, name, target, args },
  results: [{ target, outcome: { kind: 'returned', type: 'i32', value } }],
}));
const samples = ['main.zry', 'control-flow.zry'];

async function exercise(vscode, config, { format, until }) {
  const command = (name, ...args) => vscode.commands.executeCommand(name, ...args);
  const workspace = join(config.workspace, 'pilot');
  const manifest = await fs.readFile(join(config.setup, 'setup.json'));
  assert.equal(sha(manifest), config.digest);
  const { files } = JSON.parse(manifest);
  assert.equal(vscode.workspace.isTrusted, true);
  await fs.mkdir(workspace);
  const runs = [], documents = [];
  for (const [index, name] of samples.entries()) {
    const profile = cases[index * 2].selection.profile;
    await command('zryna.selectEditorProfile', profile);
    const path = join(workspace, name);
    const original = await fs.readFile(join(config.setup, 'examples', name));
    const pin = files.find(file => file.path === 'examples/' + name);
    assert.equal(original.length, pin.size);
    assert.equal(sha(original), pin.sha256);
    await fs.writeFile(path, original, { flag: 'wx' });
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    await vscode.window.showTextDocument(document, { preview: false });
    assert.equal(document.languageId, 'zryna');
    await command('zryna.selectEditorProfile', profile);
    const diagnostics = () => vscode.languages.getDiagnostics(document.uri);
    const before = document.getText();
    assert.equal(before, original.toString());
    const saved = await format(document);
    assert.notEqual(saved, before);
    assert.equal(document.isDirty, false);
    assert.equal(await fs.readFile(path, 'utf8'), saved);
    await until(() => !diagnostics().length, 'formatted ' + name);
    documents.push({ name, original: pin.sha256, saved: sha(saved) });
    for (const { selection, results } of cases.filter(item => item.selection.profile === profile)) {
      await vscode.window.showTextDocument(document);
      assert.equal(vscode.window.activeTextEditor?.document, document);
      const run = await command('zryna.run', structuredClone(selection));
      assert.deepEqual(run?.selection, { ...selection, resultType: 'i32' });
      assert.deepEqual(run.results, results);
      assert.equal(run.hash, sha(saved));
      assert.equal(run.target, selection.target);
      runs.push({ project: basename(run.project), selection, results: run.results, hash: run.hash });
    }
    if (index === 0) await invalidExample(vscode, document, saved, until);
  }
  return { documents, runs, diagnostic: 'ZRYNA-M1006', recovered: true };
}

async function invalidExample(vscode, document, saved, until) {
  assert.equal(saved.split('x + y').length, 2);
  const y = saved.indexOf('x + y') + 4;
  const editor = await vscode.window.showTextDocument(document);
  const span = new vscode.Range(document.positionAt(y), document.positionAt(y + 1));
  const diagnostics = () => vscode.languages.getDiagnostics(document.uri);
  assert.equal(await editor.edit(edit => edit.replace(span, 'missing')), true);
  try {
    const version = document.version;
    await until(() => diagnostics().some(item => item.code === 'ZRYNA-M1006'
      && document.getText(item.range) === 'missing'), 'missing identifier');
    const edits = await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider',
      document.uri, { tabSize: 2, insertSpaces: true });
    assert.equal(edits?.length ?? 0, 0);
    assert.equal(document.version, version);
    assert.equal(document.getText(), saved.replace('x + y', 'x + missing'));
    assert.equal(await fs.readFile(document.uri.fsPath, 'utf8'), saved);
  } finally {
    assert.equal(vscode.window.activeTextEditor?.document, document);
    await vscode.commands.executeCommand('undo');
    await until(() => document.getText() === saved, 'undo of invalid edit');
    // A text change clears diagnostics immediately. Wait for the server to answer on this revision.
    const version = document.version;
    const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider',
      document.uri, document.positionAt(y));
    assert.equal(definitions?.length, 1, 'restored definition');
    assert.equal(definitions[0].uri.fsPath, document.uri.fsPath);
    assert.equal(document.getText(definitions[0].range), 'y');
    assert.equal(document.version, version);
    await until(() => !diagnostics().length, 'undo and diagnostic recovery');
  }
}

// A Run error can wait for a notification to be dismissed. Return control to the
// host's normal quit path while the original process owner still has its full safeguards.
async function withinBudget(end, attempt) {
  const remaining = end - Date.now();
  if (!Number.isSafeInteger(remaining) || remaining <= 0) return { failed: true };
  let timer;
  try {
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ failed: true }), Math.min(remaining, 315000));
    });
    return await Promise.race([attempt(), timeout]);
  } finally { clearTimeout(timer); }
}

module.exports = { exercise, cases, samples, withinBudget };
