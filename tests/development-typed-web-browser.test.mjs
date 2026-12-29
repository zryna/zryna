import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { verifyBrowser } from './scalar-host/browser-fixture.mjs';
import { createDemoServer } from '../examples/typed-web/serve.mjs';
import { componentLimit } from '../examples/typed-web/protocol.mjs';

const browserRoot = process.env.ZRYNA_TYPED_WEB_BROWSER;
const assets = process.env.ZRYNA_TYPED_WEB_ASSETS;
const pin = JSON.parse(readFileSync(new URL('./scalar-host/browser-pin.json', import.meta.url)));
const cases = [
  [0, 0, 0], [20, 22, 42], [-11, 4, -7], [2147483647, 1, -2147483648],
  [-2147483648, -1, 2147483647], [-2147483648, 2147483647, -1], [1073741824, 1073741824, -2147483648],
];

async function host(t, assetRoot, options) {
  const server = createDemoServer(assetRoot, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return 'http://127.0.0.1:' + server.address().port;
}

function missingComponentFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'zryna-typed-web-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const name of ['assets.json', 'ui.mjs', 'kernel-js.mjs', 'kernel-component.mjs']) {
    copyFileSync(join(assets, name), join(root, name));
  }
  return root;
}

async function isolate(browser, origin, run) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const unexpected = [];
  try {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      unexpected.push(url.origin);
      return route.abort();
    });
    await run(await context.newPage(), context);
    assert.deepEqual(unexpected, [], 'no outside origin requests');
  } finally {
    await context.close();
  }
}

async function submit(page, score, bonus) {
  await page.getByLabel('Score', { exact: true }).fill(String(score));
  await page.getByLabel('Bonus', { exact: true }).fill(String(bonus));
  return page.evaluate(() => new Promise((resolve, reject) => {
    const form = document.querySelector('form');
    const view = document.querySelector('#answer');
    const before = view.dataset.sequence;
    const start = performance.now();
    const numeric = value => value === undefined ? null : Number(value);
    const timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error('No result was rendered'));
    }, 7000);
    const observer = new MutationObserver(() => {
      if (view.dataset.sequence === before || view.dataset.sequence === undefined) return;
      clearTimeout(timer);
      observer.disconnect();
      resolve({
        text: view.textContent, code: view.dataset.code ?? null,
        interactionMs: performance.now() - start,
        handlerMs: numeric(view.dataset.handlerMs), computeMs: numeric(view.dataset.computeMs),
      });
    });
    observer.observe(view, { attributes: true, childList: true, subtree: true, characterData: true });
    form.requestSubmit();
  }));
}

async function boot(page, origin, mode) {
  const backend = mode === 'js' ? 'javascript' : 'webassembly';
  await page.goto(origin + '/?backend=' + mode);
  await page.locator('#status[data-backend="' + backend + '"]').waitFor({ timeout: 7000 });
  return page.locator('#status').evaluate(element => {
    const measure = value => value === undefined ? null : Number(value);
    const resource = path => {
      const record = performance.getEntriesByName(new URL(path, location.href).href).at(-1);
      return record ? { transferBytes: record.transferSize, bodyBytes: record.decodedBodySize,
        transferMs: record.responseEnd - record.responseStart } : null;
    };
    return {
      readyMs: measure(element.dataset.readyMs),
      moduleMs: measure(element.dataset.moduleMs),
      moduleTransferMs: measure(element.dataset.moduleTransferMs),
      moduleTransferBytes: measure(element.dataset.moduleTransferBytes),
      instantiateMs: measure(element.dataset.instantiateMs),
      downloadMs: measure(element.dataset.downloadMs),
      component: resource('/assets/kernel.wasm'),
      ui: resource('/assets/ui.mjs'),
    };
  });
}

test('pinned browser verifies both kernels, malformed inputs, fallback and worker teardown',
  { skip: !browserRoot && !assets, timeout: 60_000 }, async t => {
    assert(browserRoot && assets, 'both browser and assets directories are required');
    assert.equal(process.version, 'v22.22.1');
    assert.equal(createRequire(import.meta.url)('playwright-core/package.json').version, pin.runnerVersion);
    const executablePath = await verifyBrowser(browserRoot);
    let browser;
    try {
      const origin = await host(t, assets);
      const missingAssets = missingComponentFixture(t);
      const fallbackOrigin = await host(t, missingAssets);
      const suppressedOrigin = await host(t, assets, { omitWasm: true });
      writeFileSync(join(missingAssets, 'kernel-component.mjs'), 'tampered loader');
      assert.throws(() => createDemoServer(missingAssets), { code: 'ERR_ASSERTION' });
      browser = await chromium.launch({ executablePath, chromiumSandbox: true, headless: true,
        timeout: 10000, args: ['--disable-background-networking'] });
      assert.equal(browser.version(), pin.browserVersion);
      const observations = { host: process.platform + '-' + process.arch, browser: browser.version(), node: process.version,
        javascript: { cold: [], calls: [] }, webassembly: { cold: [], calls: [] } };
      for (let round = 0; round < 3; round++) {
        for (const mode of round % 2 ? ['wasm', 'js'] : ['js', 'wasm']) {
          const observed = observations[mode === 'js' ? 'javascript' : 'webassembly'];
          await isolate(browser, origin, async page => {
            const startup = await boot(page, origin, mode);
            for (const timing of [startup.readyMs, startup.moduleMs, startup.moduleTransferMs, startup.ui?.transferMs]) {
              assert(Number.isFinite(timing) && timing >= 0, 'recorded startup timing');
            }
            if (mode === 'wasm') {
              for (const timing of [startup.instantiateMs, startup.downloadMs, startup.component?.transferMs]) {
                assert(Number.isFinite(timing) && timing >= 0, 'recorded component timing');
              }
              assert(startup.component.bodyBytes > 0, 'recorded component size');
            } else assert.equal(startup.component, null);
            observed.cold.push(startup);
            for (const [score, bonus, expected] of cases) {
              const result = await submit(page, score, bonus);
              assert.equal(result.text, String(expected));
              assert.equal(result.code, null);
              for (const timing of [result.interactionMs, result.handlerMs, result.computeMs]) {
                assert(Number.isFinite(timing) && timing >= 0, 'recorded interaction timing');
              }
              observed.calls.push(result);
            }
            if (round !== 0) return;

            for (const invalid of ['-0', '1.5', '01', '2147483648', 'NaN', ' 4']) {
              const result = await submit(page, invalid, 1);
              assert.equal(result.code, 'invalid-i32');
              assert.equal(result.computeMs, null);
            }
            assert.equal(page.workers().length, 1);
            const worker = page.workers()[0];
            assert.equal(await worker.evaluate(() => typeof document), 'undefined');
            assert.equal(await worker.evaluate(async () => {
              try { await fetch('/'); return 'permitted'; }
              catch { return 'denied'; }
            }), 'denied');
            const closed = once(worker, 'close');
            await page.getByRole('button', { name: 'Close kernel' }).click();
            await closed;
            assert.equal(await page.locator('#status').textContent(), 'Closed');
            assert(await page.getByRole('button', { name: 'Calculate' }).isDisabled());
            assert.equal(page.workers().length, 0);
            await page.getByRole('button', { name: 'Restart kernel' }).click();
            await page.locator('#status[data-backend]').waitFor({ timeout: 7000 });
            assert.equal((await submit(page, 20, 22)).text, '42');
            const originalBackend = await page.locator('#status').getAttribute('data-backend');
            const retired = once(page.workers()[0], 'close');
            const next = originalBackend === 'javascript' ? 'webassembly' : 'javascript';
            await page.getByLabel('Kernel').selectOption(next);
            await retired;
            await page.locator('#status[data-backend="' + next + '"]').waitFor({ timeout: 7000 });
            assert.equal((await submit(page, -2, -3)).text, '-5');
          });
        }
      }
      await isolate(browser, origin, async (page, context) => {
        let started;
        let release;
        const startedRead = new Promise(resolve => { started = resolve; });
        const barrier = new Promise(resolve => { release = resolve; });
        await context.route('**/assets/kernel.wasm', async route => {
          started();
          await barrier;
          await route.continue().catch(() => {});
        });
        try {
          await page.goto(origin + '/?backend=wasm');
          await startedRead;
          await page.getByLabel('Kernel').selectOption('javascript');
          await page.locator('#status[data-backend="javascript"]').waitFor({ timeout: 7000 });
        } finally {
          release();
        }
        assert.equal((await submit(page, 2, 4)).text, '6');
        assert.equal(await page.locator('#status').getAttribute('data-backend'), 'javascript');
      });
      for (const available of [fallbackOrigin, suppressedOrigin]) {
        await isolate(browser, available, async page => {
          await page.goto(available + '/?backend=wasm');
          await page.locator('#status[data-backend="javascript"][data-fallback="true"]').waitFor({ timeout: 7000 });
          assert.match(await page.locator('#status').textContent(), /JavaScript fallback/);
          assert.equal((await submit(page, 9, 3)).text, '12');
        });
      }

      const bytes = readFileSync(join(assets, 'kernel.wasm'));
      const substituted = Buffer.from(bytes);
      substituted[substituted.length - 1] ^= 1;
      for (const [name, response, code] of [
        ['redirect', { status: 302, headers: { Location: '/redirect-must-not-be-followed' } }, 'invalid-component'],
        ['wrong media type', { body: bytes, contentType: 'text/html' }, 'invalid-component'],
        ['oversized length', { body: bytes, headers: {
          'Content-Type': 'application/wasm', 'Content-Length': String(componentLimit + 1),
        } }, 'invalid-component'],
        ['substituted bytes', { body: substituted, contentType: 'application/wasm' }, 'invalid-component'],
        ['transport failure', null, 'backend-failed'],
      ]) {
        await isolate(browser, origin, async (page, context) => {
          const followed = [];
          context.on('request', request => {
            if (new URL(request.url()).pathname === '/redirect-must-not-be-followed') followed.push(request);
          });
          await context.route('**/assets/kernel.wasm', route => response ? route.fulfill(response) : route.abort('failed'));
          await page.goto(origin + '/?backend=wasm');
          await page.locator('#status[data-code="' + code + '"]').waitFor({ timeout: 7000 });
          assert.equal(await page.locator('#status').getAttribute('data-fallback'), null, name);
          assert(await page.getByRole('button', { name: 'Calculate' }).isDisabled(), name);
          assert.deepEqual(followed, [], name);
          await page.getByLabel('Kernel').selectOption('javascript');
          await page.locator('#status[data-backend="javascript"]').waitFor({ timeout: 7000 });
          assert.equal((await submit(page, 9, 3)).text, '12', name);
        });
      }
      t.diagnostic(JSON.stringify(observations));
    } finally {
      try { await browser?.close(); }
      finally { await verifyBrowser(browserRoot); }
    }
  });
