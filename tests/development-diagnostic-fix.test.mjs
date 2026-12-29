import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { CorrectionSession } from '../scripts/dev/diagnostic-fix.mjs';
import { digest } from '../scripts/dev/workspace.mjs';

const binary = process.env.ZRYNA_NATIVE_CHECK;
const native = { skip: !binary };
const schema = JSON.parse(readFileSync(new URL('../spec/diagnostics/diagnostic-fix-v1.schema.json', import.meta.url)));
const entry = 'main.zry';
const expression = 'total − known';
const original = '// नमस्ते − 💧\r\nexport function part(known: i32, total: i32): i32 { return total − known; }\r\n';
const corrected = original.replace(expression, 'total - known');
const documents = (text = original) => [{ path: entry, text }];
const create = (files = documents()) => new CorrectionSession({ entry, documents: files, binary });
const approve = preview => ({ approve: preview.approval });

test('only complete bounded flat workspace documents are accepted', () => {
  for (const path of ['../main.zry', 'lib/a.zry', '/absolute.zry', 'C:\\test.zry', 'CON.zry',
    'bad\n.zry', '.git/main.zry', 'main.zry:stream', 'a.zry\0']) {
    assert.throws(() => create([...documents(), { path, text: '' }]));
  }
  for (const files of [[], [{ path: 'other.zry', text: '' }], documents('\ud800'), documents('a'.repeat(1048577)),
    [...documents(), { path: 'MAIN.zry', text: '' }], [...documents(), ...documents()],
    [...documents(), { path: 'b.zry', text: '', run: 'other' }]]) {
    assert.throws(() => create(files), /invalid correction/);
  }
  assert.throws(() => new CorrectionSession({ entry, documents: documents(), binary: 'relative-check' }));
});

test('verified v2 location binds exact UTF-8 bytes, CRLF and a one-use edit', native, async () => {
  const input = documents();
  const session = create(input);
  input[0].text = 'different';
  const before = session.current;
  const preview = await session.preview();
  assert.deepEqual(preview, await session.preview());
  assert.equal(session.current, before);
  assert.equal(before.files[0].text, original);
  assert.equal(preview.revision, before.revision);
  assert.equal(preview.version, 1);
  assert.deepEqual(Object.keys(preview).sort(), [...schema.required].sort());
  const edit = preview.edits[0];
  assert.deepEqual(Object.keys(edit).sort(), [...schema.properties.edits.items.required].sort());
  for (const [key, rule] of Object.entries(schema.properties)) {
    if (rule.const) assert.equal(preview[key], rule.const);
    if (rule.pattern) assert.match(preview[key], new RegExp(rule.pattern));
  }
  const start = Buffer.byteLength(original.slice(0, original.lastIndexOf('−')));
  assert.deepEqual(edit, { path: entry, start, end: start + 3, before: '−', after: '-', sourceSha256: digest(original) });
  const actual = await session.apply(JSON.parse(JSON.stringify(preview)), approve(preview));
  assert.equal(actual.version, 2);
  assert.equal(actual.files[0].text, corrected);
  assert.equal(await session.preview(), null);
  await assert.rejects(session.apply(preview, approve(preview)), /stale/);
});

test('ambiguous diagnostics, unrelated errors and a failed cold recheck give no edit', native, async () => {
  for (const text of [original.replace(expression, 'total − known − 1'),
    original.replace(expression, 'missing − known'), original.replace(expression, 'total ÷ known'),
    original.replace(expression, 'total − true'), corrected]) {
    const session = create(documents(text));
    assert.equal(await session.preview(), null);
    assert.equal(session.current.files[0].text, text);
  }
});

test('approval is explicit and never authorizes an overlapping, redirected or fabricated edit', native, async () => {
  const session = create();
  const preview = await session.preview();
  const [edit] = preview.edits;
  await assert.rejects(session.apply(preview), /approval/);
  await assert.rejects(session.apply(preview, { approve: '0'.repeat(64) }), /approval/);
  for (const edits of [[edit, edit], [{ ...edit, path: '../main.zry' }], [{ ...edit, after: '+' }]]) {
    await assert.rejects(session.apply({ ...preview, edits }, approve(preview)), /unverified/);
  }
  assert.equal(session.current.files[0].text, original);
});

test('dependency changes, undo and races invalidate the whole preview', native, async () => {
  const files = [...documents('import { same } from "./lib.zry";\n'
    + original.replace(expression, 'same(total) − known')),
    { path: 'lib.zry', text: 'export function same(a: i32): i32 { return a; }\n' }];
  const session = create(files);
  const preview = await session.preview();
  assert.ok(preview);
  session.replace([files[0], { ...files[1], text: files[1].text + '\n' }]);
  await assert.rejects(session.apply(preview, approve(preview)), /stale/);
  session.replace(files);
  await assert.rejects(session.apply(preview, approve(preview)), /stale/);
  const again = await session.preview();
  const pending = session.apply(again, approve(again));
  session.replace(files);
  await assert.rejects(pending, /stale/);
  assert.equal(session.current.files.find(file => file.path === entry).text, files[0].text);
});

test('closing the entry or exceeding the document budget invalidates pending and old approvals', native, async () => {
  for (const unavailable of [[], [{ path: 'renamed.zry', text: original }],
    documents('é'.repeat(524289))]) {
    const session = create();
    const preview = await session.preview();
    const pending = session.apply(preview, approve(preview));
    assert.throws(() => session.replace(unavailable), /invalid correction input/);
    await assert.rejects(pending, /stale correction/);
    assert.equal(session.current, null);
    assert.equal(await session.preview(), null);
    await assert.rejects(session.apply(preview, approve(preview)), /stale correction/);

    session.replace(documents());
    assert.equal(session.current.version, preview.version + 2);
    assert.notEqual(session.current.revision, preview.revision);
    await assert.rejects(session.apply(preview, approve(preview)), /stale correction/);
    const fresh = await session.preview();
    assert.notEqual(fresh.approval, preview.approval);
    await assert.rejects(session.apply(fresh, approve(preview)), /explicit approval/);
    const applied = await session.apply(fresh, approve(fresh));
    assert.equal(applied.files[0].text, corrected);
  }
});

test('identical buffers in a separately opened editor require their own approval', native, async () => {
  const first = create();
  const second = create();
  const preview = await first.preview();
  const next = await second.preview();
  assert.notEqual(preview.revision, next.revision);
  assert.notEqual(preview.approval, next.approval);
  await assert.rejects(second.apply(preview, approve(preview)), /stale/);
  await assert.rejects(second.apply(next, approve(preview)), /approval/);
  assert.equal(second.current.files[0].text, original);
  assert.equal((await second.apply(next, approve(next))).files[0].text, corrected);
});

test('cancel before a preview or during a recheck leaves every document unchanged', native, async () => {
  const session = create();
  const before = session.current;
  await assert.rejects(session.preview({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  const preview = await session.preview();
  const controller = new AbortController();
  const pending = session.apply(preview, { ...approve(preview), signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(session.current, before);
});

test('a native correction result observed after the deadline is rejected', native, async t => {
  const session = create();
  const before = session.current;
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  const pending = session.preview();
  now += 30_001;
  await assert.rejects(pending, /native check deadline exceeded/);
  assert.equal(session.current, before);
  assert.equal((await session.preview()).code, 'ZRYNA-F1501');
});

test('an unconfirmed native close rejects the preview and retains its private copy', native, async t => {
  const parent = mkdtempSync(join(tmpdir(), 'correction-close-test-'));
  const key = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[key];
  process.env[key] = parent;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    rmSync(parent, { recursive: true, maxRetries: 2 });
  });
  const session = create();
  const before = session.current;
  const once = ChildProcess.prototype.once;
  let actualClose;
  t.mock.method(ChildProcess.prototype, 'once', function(event, listener) {
    if (event !== 'close' || actualClose) return once.call(this, event, listener);
    // Deliver the actual close to the fixture, while withholding it from the checker.
    actualClose = new Promise(resolve => once.call(this, event, resolve));
    return this;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = assert.rejects(session.preview(), /native check close unconfirmed, scratch retained/);
  t.mock.timers.tick(35_000);
  await pending;
  assert(actualClose);
  await actualClose;
  const names = readdirSync(parent);
  assert.equal(names.length, 1);
  assert.match(names[0], /^zr-fix-/u);
  assert.equal(readFileSync(join(parent, names[0], entry), 'utf8'), original);
  assert.equal(session.current, before);
});
