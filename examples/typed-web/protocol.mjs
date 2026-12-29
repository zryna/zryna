export const componentLimit = 32 * 1024;
export const deadlineMs = 5000;

/** @typedef {'invalid-i32'|'wrong-arity'|'backend-unavailable'|'invalid-component'|'backend-failed'|'deadline'|'busy'|'closed'} ErrorCode */
/** @param {ErrorCode} code */
export const fail = code => ({ ok: false, code });

export function isI32(value) {
  return Number.isInteger(value) && !Object.is(value, -0) &&
    value >= -2147483648 && value <= 2147483647;
}

export function parseI32(text) {
  if (typeof text !== 'string' || text.length > 11 || !/^-?(?:0|[1-9][0-9]*)$/.test(text)) {
    return fail('invalid-i32');
  }
  const value = Number(text);
  return isI32(value) ? { ok: true, value } : fail('invalid-i32');
}

export function validatePair(args) {
  if (!Array.isArray(args) || args.length !== 2) return fail('wrong-arity');
  return (isI32(args[0]) && isI32(args[1])) ? null : fail('invalid-i32');
}

const workerFailures = {
  initialize: new Set(['backend-unavailable', 'invalid-component', 'backend-failed', 'deadline']),
  run: new Set(['invalid-i32', 'wrong-arity', 'backend-failed', 'deadline']),
};
const duration = value => Number.isFinite(value) && value >= 0;

export function readWorkerResult(result, operation, expectedBackend) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  if (result.ok === false) return workerFailures[operation].has(result.code) ? fail(result.code) : null;
  if (result.ok !== true) return null;
  if (operation === 'run') {
    const { value, computeMs } = result;
    return isI32(value) && duration(computeMs) ? { ok: true, value, computeMs } : null;
  }

  const { backend, moduleMs, instantiateMs, moduleTransferMs, moduleTransferBytes } = result;
  if (backend !== expectedBackend || !duration(moduleMs)) return null;
  if (backend === 'javascript' ? instantiateMs !== null : !duration(instantiateMs)) return null;
  const recordedTransfer = duration(moduleTransferMs) &&
    Number.isSafeInteger(moduleTransferBytes) && moduleTransferBytes >= 0;
  if (!recordedTransfer && (moduleTransferMs !== null || moduleTransferBytes !== null)) return null;
  return { ok: true, backend, moduleMs, instantiateMs, moduleTransferMs, moduleTransferBytes };
}

export async function readComponent(response) {
  if (response.type === 'error') return fail('backend-failed');
  if (response.redirected || response.type === 'opaqueredirect') {
    await response.body?.cancel().catch(() => {});
    return fail('invalid-component');
  }
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => {});
    return fail('backend-unavailable');
  }
  const length = response.headers.get('content-length');
  const encoding = response.headers.get('content-encoding');
  if (!response.ok || response.headers.get('content-type') !== 'application/wasm'
      || (encoding !== null && encoding !== 'identity')
      || !/^[1-9][0-9]*$/.test(length ?? '') || Number(length) > componentLimit || !response.body) {
    await response.body?.cancel().catch(() => {});
    return fail('invalid-component');
  }
  const bytes = new Uint8Array(Number(length));
  const stream = response.body.getReader();
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await stream.read();
      if (done) break;
      if (offset + value.byteLength > bytes.length) {
        await stream.cancel();
        return fail('invalid-component');
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } catch {
    return fail('invalid-component');
  } finally {
    stream.releaseLock();
  }
  return offset === bytes.length ? { ok: true, bytes } : fail('invalid-component');
}
