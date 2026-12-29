import { deadlineMs, fail, readComponent, readWorkerResult, validatePair } from './protocol.mjs';

export function openKernel(preferred) {
  const controller = new AbortController();
  let worker;
  let pending;
  let closed = false;
  let sequence = 0;
  let closeReason = 'closed';

  function finish(result) {
    if (!pending) return;
    const request = pending;
    pending = undefined;
    clearTimeout(request.timeout);
    request.resolve(result);
  }

  function stop(reason) {
    if (closed) return;
    if (reason === 'backend-failed' && pending && performance.now() >= pending.expiresAt) {
      reason = 'deadline';
    }
    closed = true;
    closeReason = reason;
    controller.abort();
    worker?.terminate();
    worker = undefined;
    finish(fail(reason));
  }

  function ask(operation, fields, transfer) {
    if (closed) return Promise.resolve(fail(closeReason));
    if (pending) return Promise.resolve(fail('busy'));
    return new Promise(resolve => {
      const id = ++sequence;
      pending = { id, operation, backend: fields.backend, resolve, expiresAt: performance.now() + deadlineMs,
        timeout: setTimeout(() => stop('deadline'), deadlineMs) };
      try {
        worker.postMessage({ id, operation, ...fields }, transfer);
      } catch {
        stop('backend-failed');
      }
    });
  }

  async function initialize() {
    if (!['javascript', 'webassembly'].includes(preferred)) return fail('backend-unavailable');
    let backend = preferred;
    let fallback = false;
    let downloadMs = null;
    let bytes;
    if (preferred === 'webassembly') {
      const started = performance.now();
      const expiry = setTimeout(() => stop('deadline'), deadlineMs);
      let asset;
      try {
        const response = await fetch('/assets/kernel.wasm', {
          cache: 'no-store', redirect: 'manual', signal: controller.signal,
        });
        asset = await readComponent(response);
      } catch {
        asset = fail('backend-failed');
      } finally {
        clearTimeout(expiry);
      }
      if (closed) return fail(closeReason);
      downloadMs = performance.now() - started;
      if (downloadMs >= deadlineMs) {
        stop('deadline');
        return fail('deadline');
      }
      if (asset.ok) bytes = asset.bytes;
      else if (asset.code === 'backend-unavailable') {
        backend = 'javascript';
        fallback = true;
      } else return asset;
    }
    if (closed) return fail(closeReason);
    try {
      worker = new Worker('/kernel-worker.mjs', { type: 'module' });
    } catch {
      return fail('backend-unavailable');
    }
    worker.addEventListener('message', ({ data }) => {
      if (!pending || data?.id !== pending.id) return;
      // A queued timer may run after this message on a busy host thread.
      if (performance.now() >= pending.expiresAt) {
        stop('deadline');
        return;
      }
      const result = readWorkerResult(data.result, pending.operation, pending.backend);
      if (result) finish(result);
      else stop('backend-failed');
    });
    worker.addEventListener('error', () => stop('backend-failed'));
    worker.addEventListener('messageerror', () => stop('backend-failed'));
    let start = await ask('initialize', { backend, bytes }, bytes ? [bytes.buffer] : []);
    if (!start.ok && start.code === 'backend-unavailable' && backend === 'webassembly' && !closed) {
      fallback = true;
      start = await ask('initialize', { backend: 'javascript' }, []);
    }
    if (closed) return fail(closeReason);
    if (!start.ok) {
      stop(start.code);
      return start;
    }
    return { ...start, fallback, downloadMs };
  }

  const ready = initialize();
  return {
    ready,
    async run(...args) {
      if (closed) return fail(closeReason);
      const invalid = validatePair(args);
      if (invalid) return invalid;
      const initialized = await ready;
      return initialized.ok ? ask('run', { args }, []) : initialized;
    },
    close() { stop('closed'); },
  };
}
