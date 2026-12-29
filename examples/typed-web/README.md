# Compare typed browser kernels in React

The calculator uses the same checked Zryna source for JavaScript and WebAssembly. Enter a
score and bonus, then select a kernel. Both accept signed 32-bit integers and return their
wrapping sum. The application rejects fractional values, whitespace, negative zero and
values outside the carrier range before posting work to the kernel.

This is a checkout example for [#620](https://github.com/zryna/zryna/issues/620). The [typed adapter
contract](../../spec/interop/JS_WASM_ADAPTERS_V1.md) describes a broader design. This example
uses the existing scalar JavaScript emitter and [browser component profile](../../docs/BROWSER_COMPONENT_V1.md)
for the same single export. Rendering, form state and backend selection belong to the React host.

## Prepare and run

Use Node.js 22.22.1, pnpm 11.18.0 and a prebuilt compiler from this checkout. Prepare the UI
dependencies outside the compiler checkout. These public versions come from
[the example's material lock](ui-material.json). The commands below use an already populated
local pnpm store and perform no package downloads or install scripts.

```sh
work=$(mktemp -d)
packages="$work/packages"
mkdir "$packages"
printf '{"private":true}\n' > "$packages/package.json"
pnpm --dir "$packages" add --offline --ignore-scripts --save-exact \
  react@19.2.8 react-dom@19.2.8 scheduler@0.27.0 esbuild@0.28.2
esbuild=$(cd "$packages" && node -p '
  const requireFromEsbuild = require("node:module").createRequire(require.resolve("esbuild"));
  requireFromEsbuild.resolve("@esbuild/" + process.platform + "-" + process.arch +
    (process.platform === "win32" ? "/esbuild.exe" : "/bin/esbuild"));
')
node examples/typed-web/build.mjs \
  --compiler /absolute/path/to/zryna --esbuild "$esbuild" \
  --react-root "$packages" --output "$work/assets"
node examples/typed-web/serve.mjs --assets "$work/assets"
```

Open [the loopback demo](http://127.0.0.1:8000/). On Windows, use a caller-chosen native directory
for the packages and assets, run the same pnpm and Node commands with absolute paths, and
pass the native compiler and bundled esbuild executable with their `.exe` extensions.
The asset directory must be new. The builder verifies the compiler's bundle manifests,
checks exact artifact sizes and hashes, and removes its temporary compiler bundles. The
UI builder reads only the reviewed React, React DOM and Scheduler inputs and the local
host modules. Keep the private assets directory while serving the demo.

Use `--javascript-only` on the server to try the optional binary fallback. The server also
omits both component routes if either component file is absent from the prepared assets.
Select WebAssembly to see the fallback when the binary response is missing or the browser
lacks WebAssembly. Redirects, invalid response headers, and substituted bytes display a
validation error. A transport failure displays a kernel error. Select JavaScript to recover.
The Wasm download and each worker request have separate five-second deadlines. The host discards
results it observes at or after the deadline, even while the timeout callback is still queued.
Close kernel terminates the worker and discards any pending result. Restart kernel starts a
fresh worker.

The JavaScript and WebAssembly adapters use the same private worker protocol. The host checks that
initialization names the requested backend and that a successful call returns a signed 32-bit
integer and valid timing. An invalid reply closes the worker and displays a kernel error.
The worker has no DOM and its response policy denies network APIs and subworkers. The host serves only a fixed
inventory of routes, bounds the component response before transfer, and hands its bytes to the
compiler-generated loader. That loader verifies the complete component and supplies an empty
import object to the retained core. The generated TypeScript declaration is in the assets
directory alongside the loader. The host retains no guest buffer or allocator handle.

## Verify locally

Set `ZRYNA_TYPED_WEB_ASSETS` to the new asset directory and `ZRYNA_TYPED_WEB_BROWSER` to
the browser directory of an existing [reviewed Chrome fixture](../../tests/scalar-host/README.md).
The browser test verifies the pinned fixture, opens a sandboxed browser, rejects outside-origin
requests and closes every browser context and worker. The suite checks both an absent component
and deliberate omission, rejects invalid responses, and confirms that redirects are never
followed. Run both test suites from the compiler root after a frozen dependency install.

```sh
node --test tests/development-typed-web.test.mjs tests/development-typed-web-browser.test.mjs
```

To replay on native Windows without rebuilding, copy the prepared assets and their SHA-256
checksums to a private Windows directory. Compare all six files with the Linux checksums using
`Get-FileHash -Algorithm SHA256`, then run the tests with pinned native Node and the reviewed
Windows browser fixture from a native checkout.

```powershell
$env:ZRYNA_TYPED_WEB_ASSETS = (Resolve-Path 'D:\private-test\assets').Path
$env:ZRYNA_TYPED_WEB_BROWSER = (Resolve-Path 'D:\private-test\browser').Path
node --test tests/development-typed-web.test.mjs tests/development-typed-web-browser.test.mjs
```

The expected result is nine passing tests and zero skips. The browser test reports a skip
when both variables are unset. The built assets and local observations belong to this example.
Development versus clean-build and release evidence remain separate
[under #614](https://github.com/zryna/zryna/issues/614).

## Observed costs

Ubuntu 26.04 x64 under WSL2, verified Chrome for Testing 153.0.8010.12 and Node 22.22.1,
with a compiler built from `6479e1c539f0b1b50ef773c75c73135937cf9594`. The numbers are from
one loopback browser run with three fresh contexts and 21 successful corpus interactions per
kernel. Each cell shows nearest-rank p50 / p95 when timing is measured in milliseconds.

| Measure | JavaScript | WebAssembly |
| --- | ---: | ---: |
| Guest artifact bytes | 1,330 | 302 |
| Required separate loader bytes | n/a | 4,196 |
| Navigation to kernel ready, ms | 121.2 / 191.0 | 130.8 / 175.6 |
| Worker module load including evaluation, ms | 6.5 / 12.5 | 6.1 / 8.3 |
| Worker module transfer only, ms | 2.1 / 3.7 | 1.7 / 2.6 |
| Component transfer only, ms | n/a | 2.5 / 2.7 |
| Component fetch and bounded read, ms | n/a | 19.7 / 20.3 |
| Verified component instantiation, ms | n/a | 1.3 / 1.6 |
| Submit to DOM result, ms | 1.3 / 2.1 | 1.3 / 2.2 |
| Worker call including scalar checks, ms | 0.0 / 0.1 | 0.0 / 0.1 |

The browser reported 1,630 transferred bytes for the JavaScript guest and 4,496 for the
WebAssembly loader plus 602 for the component. Both used the same 199,106-byte UI bundle.
The smaller WebAssembly artifact required an additional loader and binary fetch. The observed
interaction timings were close, and many calls fell below the browser timer's resolution.
These three cold samples per path measure context startup in an already running browser, with
no browser process startup or public network latency. The Windows replay below uses the same verified assets in a separate local run.


### Native Windows replay

The original Windows x64 run used the pinned Chrome for Testing 153.0.8010.12 and Node 22.22.1.
All six extracted file digests matched the assets built on Linux. The two host contract tests
and the browser integration test passed, including the shared corpus, malformed input,
teardown and fallback. The run used three fresh contexts and 21 successful corpus
interactions per kernel. It contains no native Windows bundler timings.

| Measure | JavaScript | WebAssembly |
| --- | ---: | ---: |
| Navigation to kernel ready, ms | 101.9 / 128.7 | 106.4 / 107.2 |
| Worker module load including evaluation, ms | 4.1 / 4.2 | 4.5 / 4.7 |
| Worker module transfer only, ms | 0.3 / 0.4 | 0.4 / 0.6 |
| Component transfer only, ms | n/a | 0.3 / 0.6 |
| Component fetch and bounded read, ms | n/a | 23.8 / 25.9 |
| Verified component instantiation, ms | n/a | 1.3 / 2.0 |
| Submit to DOM result, ms | 1.0 / 1.8 | 0.9 / 1.5 |
| Worker call including scalar checks, ms | 0.0 / 0.1 | 0.0 / 0.1 |

The reported transfer sizes matched the Linux run. Both engines' worker call timings
were near the timer resolution on this host too.
