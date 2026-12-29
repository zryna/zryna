import { componentLimit, deadlineMs, fail, isI32, validatePair } from './protocol.mjs';

let entry;
let loading = false;

async function initialize(backend, bytes) {
  if (loading || entry || !['javascript', 'webassembly'].includes(backend)) return fail('backend-failed');
  loading = true;
  try {
    const start = performance.now();
    let module;
    let instantiateMs = null;
    let moduleMs;
    if (backend === 'webassembly') {
      if (typeof globalThis.WebAssembly?.instantiate !== 'function') return fail('backend-unavailable');
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > componentLimit) {
        return fail('invalid-component');
      }
      const loader = await import('/assets/kernel-component.mjs');
      moduleMs = performance.now() - start;
      try {
        module = await loader.instantiateBrowserComponent(bytes, { deadlineMs });
      } catch (error) {
        return fail(error.message === 'ZRYNA-B3993' ? 'deadline' : 'invalid-component');
      }
      instantiateMs = performance.now() - start - moduleMs;
    } else {
      module = await import('/assets/kernel-js.mjs');
      moduleMs = performance.now() - start;
    }
    const names = Object.keys(module);
    if (names.length !== 1 || names[0] !== 'score' || typeof module.score !== 'function') {
      return fail('backend-failed');
    }
    entry = module.score;
    const path = backend === 'webassembly' ? '/assets/kernel-component.mjs' : '/assets/kernel-js.mjs';
    const transfer = performance.getEntriesByName(new URL(path, self.location.href).href).at(-1);
    return { ok: true, backend, moduleMs, instantiateMs,
      moduleTransferMs: transfer ? transfer.responseEnd - transfer.responseStart : null,
      moduleTransferBytes: transfer ? transfer.transferSize : null };
  } catch {
    return fail('backend-failed');
  } finally {
    loading = false;
  }
}

function run(args) {
  const invalid = validatePair(args);
  if (invalid) return invalid;
  if (!entry) return fail('backend-failed');
  const start = performance.now();
  try {
    const value = entry(...args);
    if (!isI32(value)) return fail('backend-failed');
    return { ok: true, value, computeMs: performance.now() - start };
  } catch {
    return fail('backend-failed');
  }
}

self.addEventListener('message', async ({ data }) => {
  if (!Number.isSafeInteger(data?.id) || data.id < 1) return;
  const result = data.operation === 'initialize' ? await initialize(data.backend, data.bytes)
    : data.operation === 'run' ? run(data.args) : fail('backend-failed');
  self.postMessage({ id: data.id, result });
});
