import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readStableFile } from '../../scripts/m4/registry-files.mjs';
import { assetLimits } from './build.mjs';

const directory = fileURLToPath(new URL('./', import.meta.url));
const scriptType = 'text/javascript; charset=utf-8';
const mainPolicy = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const workerPolicy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'";

export function createDemoServer(directoryOfAssets, { omitWasm = false } = {}) {
  const routes = new Map();
  function add(path, bytes, type, policy = mainPolicy) {
    routes.set(path, { bytes, headers: {
      'Content-Type': type,
      'Content-Length': bytes.length,
      'Content-Security-Policy': policy,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
    } });
  }
  const page = readStableFile(join(directory, 'index.html'), 16 * 1024);
  for (const path of ['/', '/?backend=js', '/?backend=wasm']) add(path, page, 'text/html; charset=utf-8');
  add('/style.css', readStableFile(join(directory, 'style.css'), 16 * 1024), 'text/css; charset=utf-8');
  add('/kernel-worker.mjs', readStableFile(join(directory, 'kernel-worker.mjs'), 16 * 1024), scriptType, workerPolicy);
  add('/protocol.mjs', readStableFile(join(directory, 'protocol.mjs'), 16 * 1024), scriptType, workerPolicy);

  const root = realpathSync(directoryOfAssets);
  const manifest = JSON.parse(readStableFile(join(root, 'assets.json'), 8 * 1024, 'example asset inventory'));
  assert.equal(manifest.format, 'zryna.typed-web-assets.v1');
  assert.deepEqual(Object.keys(manifest.assets).sort(), Object.keys(assetLimits).sort());
  const optional = new Set(['kernel.wasm', 'kernel-component.mjs']);
  const component = [];
  for (const [name, maximum] of Object.entries(assetLimits)) {
    if (name.endsWith('.d.mts') || (omitWasm && optional.has(name))) continue;
    const file = join(root, name);
    if (optional.has(name) && !lstatSync(file, { throwIfNoEntry: false })) continue;
    const bytes = readStableFile(file, maximum, name);
    const descriptor = manifest.assets[name];
    assert.equal(bytes.length, descriptor.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), descriptor.sha256);
    if (optional.has(name)) {
      component.push([name, bytes]);
    } else {
      add('/assets/' + name, bytes, scriptType, name === 'ui.mjs' ? mainPolicy : workerPolicy);
    }
  }
  if (component.length === optional.size) {
    for (const [name, bytes] of component) {
      add('/assets/' + name, bytes, name.endsWith('.wasm') ? 'application/wasm' : scriptType, workerPolicy);
    }
  }

  return createServer((request, response) => {
    const route = routes.get(request.url);
    if (request.method !== 'GET' || !route) {
      response.writeHead(404, { 'Content-Length': 0, 'Cache-Control': 'no-store' }).end();
    } else response.writeHead(200, route.headers).end(route.bytes);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { assets: { type: 'string' }, 'javascript-only': { type: 'boolean' } } });
    assert(values.assets && isAbsolute(values.assets), '--assets requires an absolute example assets directory');
    const server = createDemoServer(values.assets, { omitWasm: values['javascript-only'] });
    server.listen(8000, '127.0.0.1', () => console.log('Open http://127.0.0.1:8000/'));
  } catch (error) {
    console.error('[typed web example] ' + error.message);
    process.exitCode = 1;
  }
}
