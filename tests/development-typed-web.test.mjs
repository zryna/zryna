import assert from 'node:assert/strict';
import test from 'node:test';
import { openKernel } from '../examples/typed-web/engine.mjs';
import {
  componentLimit, deadlineMs, parseI32, readComponent, validatePair,
} from '../examples/typed-web/protocol.mjs';

test('the example admits only exact signed i32 conversions', () => {
  for (const [text, value] of [['0', 0], ['-17', -17], ['2147483647', 2147483647], ['-2147483648', -2147483648]]) {
    assert.deepEqual(parseI32(text), { ok: true, value });
  }
  for (const text of ['', '-0', '+1', '01', '-01', '1e2', ' 1', '1\n', '3.2', '2147483648', '-2147483649', 1, null]) {
    assert.deepEqual(parseI32(text), { ok: false, code: 'invalid-i32' });
  }
  assert.equal(validatePair([0, -2147483648]), null);
  for (const args of [[], [1], [1, 2, 3], null]) assert.equal(validatePair(args).code, 'wrong-arity');
  for (const invalid of [-0, NaN, Infinity, 1.5, 2147483648, '1', null, undefined, new Number(1)]) {
    assert.equal(validatePair([invalid, 1]).code, 'invalid-i32');
  }
  assert.equal(validatePair(new Array(2)).code, 'invalid-i32');
});

test('component streaming has exact bounded bytes, type and an explicit unavailable outcome', async () => {
  const response = (bytes, length, type = 'application/wasm') =>
    new Response(bytes, { headers: { 'content-length': length, 'content-type': type } });
  const bytes = new Uint8Array([1, 2, 3]);
  assert.deepEqual(await readComponent(response(bytes, 3)), { ok: true, bytes });
  for (const candidate of [
    response(bytes, componentLimit + 1), response(bytes, 2), response(bytes, 4),
    response(bytes, 3, 'text/html'), response(bytes, 0), response(bytes, '1.5'),
    new Response(bytes, { headers: { 'content-type': 'application/wasm' } }),
    new Response(bytes, { headers: {
      'content-length': 3, 'content-type': 'application/wasm', 'content-encoding': 'gzip',
    } }),
    Response.redirect('http://127.0.0.1/'),
  ]) assert.deepEqual(await readComponent(candidate), { ok: false, code: 'invalid-component' });
  let canceled = false;
  const missing = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status: 404 });
  assert.deepEqual(await readComponent(missing), {
    ok: false, code: 'backend-unavailable',
  });
  assert(canceled);
  const cancelFailure = new Response(new ReadableStream({
    cancel() { throw new Error('response stream already closed'); },
  }), { headers: { 'content-type': 'text/html' } });
  assert.deepEqual(await readComponent(cancelFailure), { ok: false, code: 'invalid-component' });
  assert.deepEqual(await readComponent(Response.error()), { ok: false, code: 'backend-failed' });
});

const initialized = backend => ({
  ok: true, backend, moduleMs: 0.25, instantiateMs: backend === 'webassembly' ? 0.5 : null,
  moduleTransferMs: null, moduleTransferBytes: null,
});

function mockWorker(t, reply) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  const workers = [];
  class WorkerFixture extends EventTarget {
    requests = [];
    terminations = 0;

    constructor() {
      super();
      workers.push(this);
    }

    postMessage(request) {
      this.requests.push(request);
      if (reply) queueMicrotask(() => this.deliver(request.id, reply(request)));
    }

    deliver(id, result) {
      this.dispatchEvent(new MessageEvent('message', { data: { id, result } }));
    }

    terminate() { this.terminations++; }
  }

  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: WorkerFixture });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else delete globalThis.Worker;
  });
  return workers;
}

test('invalid worker initialization resolves to a typed error and closes the worker', async t => {
  let reply;
  const workers = mockWorker(t, () => reply);
  const valid = initialized('javascript');
  for (const invalid of [undefined, { ok: true, backend: 'javascript' }, initialized('webassembly'),
    { ...valid, instantiateMs: 0 }, { ...valid, moduleTransferMs: 0.2 },
    { ok: false, code: 'closed' }]) {
    reply = invalid;
    const kernel = openKernel('javascript');
    t.after(() => kernel.close());
    assert.deepEqual(await kernel.ready, { ok: false, code: 'backend-failed' });
    assert.deepEqual(await kernel.run(20, 22), { ok: false, code: 'backend-failed' });
    assert.equal(workers.at(-1).terminations, 1);
    assert.deepEqual(workers.at(-1).requests.map(request => request.operation), ['initialize']);
  }
});

test('worker results must contain a signed i32 and valid compute time', async t => {
  let reply;
  const workers = mockWorker(t, ({ operation }) => operation === 'initialize' ? initialized('javascript') : reply);
  for (const invalid of [undefined, { ok: true, value: 2147483648, computeMs: 0 },
    { ok: true, value: -0, computeMs: 0 }, { ok: true, value: true, computeMs: 0 },
    { ok: true, value: 42, computeMs: Infinity }, { ok: false, code: 'backend-unavailable' }]) {
    reply = invalid;
    const kernel = openKernel('javascript');
    t.after(() => kernel.close());
    assert.equal((await kernel.ready).ok, true);
    assert.deepEqual(await kernel.run(20, 22), { ok: false, code: 'backend-failed' });
    assert.deepEqual(await kernel.run(1, 2), { ok: false, code: 'backend-failed' });
    assert.equal(workers.at(-1).terminations, 1);
    assert.deepEqual(workers.at(-1).requests.map(request => request.operation), ['initialize', 'run']);
  }
});

test('validated replies preserve Wasm startup, typed errors and JavaScript fallback', async t => {
  let available = true;
  const workers = mockWorker(t, ({ operation, backend, args }) => {
    if (operation === 'run') return args[0] === 0 ? { ok: false, code: 'backend-failed' }
      : { ok: true, value: -2147483648, computeMs: 0 };
    if (!available && backend === 'webassembly') return { ok: false, code: 'backend-unavailable' };
    const result = initialized(backend);
    if (backend === 'webassembly') Object.assign(result, { moduleTransferMs: 0.25, moduleTransferBytes: 602 });
    return result;
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), {
    headers: { 'content-type': 'application/wasm', 'content-length': '1' },
  }));
  for (const expected of ['webassembly', 'javascript']) {
    const kernel = openKernel('webassembly');
    t.after(() => kernel.close());
    const ready = await kernel.ready;
    assert.equal(ready.backend, expected);
    assert.equal(ready.fallback, !available);
    assert.equal(ready.instantiateMs, available ? 0.5 : null);
    assert.equal(ready.moduleTransferMs, available ? 0.25 : null);
    assert.equal(ready.moduleTransferBytes, available ? 602 : null);
    assert.deepEqual(await kernel.run(0, 0), { ok: false, code: 'backend-failed' });
    assert.deepEqual(await kernel.run(2147483647, 1), { ok: true, value: -2147483648, computeMs: 0 });
    kernel.close();
    const worker = workers.at(-1);
    assert.equal(worker.terminations, 1);
    const starts = worker.requests.filter(request => request.operation === 'initialize');
    assert.deepEqual(starts.map(request => request.backend),
      available ? ['webassembly'] : ['webassembly', 'javascript']);
    available = false;
  }
});

test('worker replies observed at their deadline close startup and running kernels', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const workers = mockWorker(t);
  const starting = openKernel('javascript');
  t.after(() => starting.close());
  const first = workers[0];
  now += deadlineMs;
  first.deliver(first.requests[0].id, initialized('javascript'));
  assert.deepEqual(await starting.ready, { ok: false, code: 'deadline' });
  assert.equal(first.terminations, 1);

  const running = openKernel('javascript');
  t.after(() => running.close());
  const second = workers[1];
  second.deliver(second.requests[0].id, initialized('javascript'));
  assert.equal((await running.ready).ok, true);
  const call = running.run(20, 22);
  await Promise.resolve();
  assert.equal(second.requests.at(-1).operation, 'run');
  now += deadlineMs + 1;
  second.deliver(second.requests.at(-1).id, { ok: true, value: 42, computeMs: 0 });
  assert.deepEqual(await call, { ok: false, code: 'deadline' });
  assert.equal(second.terminations, 1);

  for (const event of ['error', 'messageerror']) {
    for (const elapsed of [deadlineMs - 1, deadlineMs, deadlineMs + 1]) {
      const kernel = openKernel('javascript');
      const current = workers.at(-1);
      now += elapsed;
      current.dispatchEvent(new Event(event));
      const code = elapsed < deadlineMs ? 'backend-failed' : 'deadline';
      assert.deepEqual(await kernel.ready, { ok: false, code });
      assert.equal(current.terminations, 1);
    }
  }
});

test('late Wasm downloads cannot launch a worker or fall back', async t => {
  let now = 0;
  let response;
  let signal;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    signal = options.signal;
    now += deadlineMs;
    return response;
  });
  const workers = mockWorker(t, ({ backend }) => initialized(backend));
  for (const asset of [
    new Response(new Uint8Array([1]), { headers: { 'content-type': 'application/wasm', 'content-length': '1' } }),
    new Response(null, { status: 404 }),
  ]) {
    response = asset;
    const kernel = openKernel('webassembly');
    t.after(() => kernel.close());
    assert.deepEqual(await kernel.ready, { ok: false, code: 'deadline' });
    assert(signal.aborted);
  }
  assert.equal(workers.length, 0);
});

test('out-of-order replies and retired workers cannot settle a newer request', async t => {
  const workers = mockWorker(t);
  const oldKernel = openKernel('javascript');
  t.after(() => oldKernel.close());
  const old = workers[0];
  old.deliver(old.requests[0].id, initialized('javascript'));
  await oldKernel.ready;

  const answer = oldKernel.run(20, 22);
  await Promise.resolve();
  const id = old.requests.at(-1).id;
  old.deliver(id - 1, undefined);
  old.deliver(id + 1, { ok: true, value: 0, computeMs: 0 });
  assert.deepEqual(await oldKernel.run(1, 2), { ok: false, code: 'busy' });
  old.deliver(id, { ok: true, value: 42, computeMs: 0 });
  assert.deepEqual(await answer, { ok: true, value: 42, computeMs: 0 });

  const cancelled = oldKernel.run(6, 7);
  await Promise.resolve();
  oldKernel.close();
  assert.deepEqual(await cancelled, { ok: false, code: 'closed' });
  assert.equal(old.terminations, 1);

  const replacement = openKernel('javascript');
  t.after(() => replacement.close());
  const replacementId = workers[1].requests[0].id;
  old.deliver(replacementId, undefined);
  workers[1].deliver(replacementId, initialized('javascript'));
  assert.equal((await replacement.ready).ok, true);
  assert.equal(workers[1].terminations, 0);

  const closing = openKernel('javascript');
  t.after(() => closing.close());
  const last = workers[2];
  last.deliver(last.requests[0].id, initialized('javascript'));
  closing.close();
  assert.deepEqual(await closing.ready, { ok: false, code: 'closed' });
  assert.equal(last.terminations, 1);
});
