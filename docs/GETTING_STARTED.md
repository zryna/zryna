# Run your first Zryna programs

Use the current `main` checkout for this tutorial. Start with scalar addition (M1),
then try modules and control flow (M2). The native frontend is the default. Compiling
with it needs neither Node.js nor pnpm. The examples below use Node.js to **run**
JavaScript and WebAssembly. Run commands at the compiler repository root.

For ownership, continue with [Your first M3 programs](M3_GETTING_STARTED.md). To keep
source and output in a separate project, use the default M1 profile and follow
[Standalone source projects](STANDALONE_PROJECTS.md). You do not need the contributor
regression suite after each edit.

## Choose the right version

Zryna v0.1.0 is an experimental, source-based Developer Preview. It is not
production-ready. It provides the documented repository-local M1–M3 workflows; it does not
include standalone binaries, package installation, or stable compatibility guarantees.
The [`v0.1.0` source preview](https://github.com/zryna/zryna/releases/tag/v0.1.0) shipped on 12 September 2026.
The later [`v0.2.3` downloads](https://github.com/zryna/zryna/releases/tag/v0.2.3)
have a [separate installation guide](BETA_INSTALLATION.md).

The [bounded generics tutorial](M7_GETTING_STARTED.md) uses explicit
`--profile bounded-generics-v1`. This checkout-only profile uses protocol v5, a separate
manifest and `bool`/`i32` entry points. It does not extend the standalone-project or
installed-distribution contracts. See the [host matrix](M7_SUPPORT.md) and the
[Linux and Windows qualification record](https://github.com/zryna/zryna/issues/416#issuecomment-6412967762).

## Prepare the checkout

With Git installed, clone into a new directory and enter it. If you already have this checkout,
open a terminal at its root instead; do not clone inside the existing workspace.

```bash
git clone https://github.com/zryna/zryna.git
cd zryna
```

Install Rust **1.97.1**, which the repository pins. Use the official
[Rust/rustup installation guide](https://rust-lang.org/tools/install/); its Windows instructions
also explain the required C++ build tools. Check `rustc --version` before continuing. Keep
installers and extracted toolchains outside this checkout; arbitrary new root files/directories
fail its strict workspace check.

Native frontend compilation needs neither Node.js nor pnpm. The first `build` example below
therefore works without frontend package installation. JavaScript and core WebAssembly `run`
commands need Node.js **22.22.1** as their target execution host. Install that exact version from
[Node.js 22.22.1 downloads](https://nodejs.org/en/download/archive/v22.22.1) to run those examples;
`node --version` must report `v22.22.1`.

In commands that execute JavaScript or WebAssembly, replace `/absolute/path/to/node` with your
real Node executable. It must be an absolute path to a regular executable, not a PATH shim,
symbolic link or Windows reparse point. Quote paths containing spaces. Source paths, unlike the
Node path, must be workspace-relative and use `/` separators.

To locate the executable behind your trusted Node installation, run this in Bash or PowerShell:

```bash
node -p "process.execPath"
```

Node's [`process.execPath`](https://nodejs.org/docs/latest-v22.x/api/process.html#processexecpath)
returns its absolute executable pathname with symbolic links resolved. Use that printed path,
not the shell's shim or alias. Check the printed executable directly: in Bash use
`"/absolute/path/to/node" --version`; in PowerShell use `& "C:\actual\path\node.exe" --version`,
replacing the example path in either case. Expect exactly `v22.22.1`. If Node is not on PATH,
start with the actual `node`/`node.exe` in your trusted installation directory.
This locates a candidate; the CLI still performs the authoritative file/reparse-point and version
checks. If it rejects a shim or linked installation path, use the direct executable in a normal
installation directory rather than bypassing validation. A successful version check alone does
not certify a platform configuration.

The first `cargo run` builds the compiler and can take time. Subsequent invocations reuse it.
Every build/run checks the workspace architecture first; there is no bypass flag.

## Add two numbers

Open `examples/universal/add.zry` in your checkout ([repository source](https://github.com/zryna/zryna/blob/main/examples/universal/add.zry)):

```typescript
export function add(a: i32, b: i32): i32 {
  return a + b;
}
```

The function takes two explicitly typed signed 32-bit integers and returns their sum. `export`
makes it callable through the CLI. First **build** a JavaScript module without invoking it:

```bash
cargo run --locked -p zryna -- build examples/universal/add.zry --target javascript --name hello-add
```

This uses the default native frontend and publishes the module without executing it. No Node
selection or pnpm install is needed for this step. Then **run** the export with typed arguments
and an explicit Node target host:

```bash
cargo run --locked -p zryna -- run examples/universal/add.zry --target javascript --name hello-add --export add --arg=i32:20 --arg=i32:22 --node /absolute/path/to/node
```

The result is `i32:42`. `i32` arithmetic wraps at signed 32-bit boundaries; it is not arbitrary-
precision arithmetic. This example needs no `--profile`: omission selects M1.

Inspect the generated module and manifest:

| Command | Committed files |
| --- | --- |
| build | `.zryna/out/hello-add.build/javascript/hello-add.mjs` and `zryna-manifest-v1.json` in that build directory |
| run | `.zryna/out/hello-add.run/javascript/hello-add.mjs` and `zryna-manifest-v1.json` in that run directory |

The manifest records the source hash, selected artifacts and, for run, typed invocation/results.
Build and run bundles may share a name because their directories differ. These are compiler
results, not a general-purpose console I/O facility.

## Select bootstrap compatibility when needed

The default native frontend supports the same versioned source profiles. To compare it with the
pinned TypeScript 6 bootstrap, install pnpm **11.18.0** using the
[pnpm installation guide](https://pnpm.io/installation#installing-a-specific-version), check
`pnpm --version`, and install the locked adapter dependencies:

```bash
pnpm install --frozen-lockfile
cargo run --locked -p zryna -- build examples/universal/add.zry --target javascript --name hello-bootstrap --provider bootstrap --node /absolute/path/to/node
cargo run --locked -p zryna -- build examples/universal/add.zry --target javascript --name hello-compare --provider compare --node /absolute/path/to/node
```

Bootstrap mode requires the pinned Node executable and adapter dependencies even for `build`.
Compare mode runs both providers and stops on disagreement; it does not fall back to either one.
`--provider native` selects the default explicitly. Native-only candidate installations reject
bootstrap/compare because they contain neither payload. Historical v1 installations retain their
original bundled provider/runtime rules. See [native provider migration](NATIVE_PROVIDER_MIGRATION.md).

## Choose a branch and call another module

`examples/control-flow/main.zry` ([source](https://github.com/zryna/zryna/blob/main/examples/control-flow/main.zry)) imports `double` from
`math.zry` ([source](https://github.com/zryna/zryna/blob/main/examples/control-flow/math.zry)). `choose` doubles its integer when `enabled` is true
and otherwise returns the integer unchanged.

Select M2 explicitly to enable Boolean arguments, relative imports and this control flow:

```bash
cargo run --locked -p zryna -- run examples/control-flow/main.zry --profile control-flow-v1 --target javascript --name hello-choose-true --export choose --arg=bool:true --arg=i32:21 --node /absolute/path/to/node
cargo run --locked -p zryna -- run examples/control-flow/main.zry --profile control-flow-v1 --target javascript --name hello-choose-false --export choose --arg=bool:false --arg=i32:21 --node /absolute/path/to/node
```

The results are `i32:42` and `i32:21`, respectively. Each `.run` directory contains its JavaScript
module and **`zryna-manifest-v2.json`**; M2 records both source modules and their import graph.
Omitting the profile does not automatically select M2. See the
[accepted control flow](M2_CONTROL_FLOW_SEMANTICS.md#accepted-control-flow) and
[module rules](M2_MODULE_CLOSURE.md) before extending the example.

## Fix a rejected invocation

This deliberately omits the second argument to `add`:

```bash
cargo run --locked -p zryna -- run examples/universal/add.zry --target javascript --name hello-arity --export add --arg=i32:20 --node /absolute/path/to/node
```

It fails with `ZRYNA-B2102` (exit status 3) before execution because the export requires two
arguments; it publishes no run bundle.
Supply the missing argument to correct it:

```bash
cargo run --locked -p zryna -- run examples/universal/add.zry --target javascript --name hello-arity --export add --arg=i32:20 --arg=i32:22 --node /absolute/path/to/node
```

Arguments must match the declared types too: `bool:true` is not an `i32`. For negative integers,
use the unambiguous form `--arg=i32:-1`. The [CLI reference](CLI.md) defines canonical spelling,
diagnostics and exit statuses.

## Edit and run again without overwriting output

Repeating the successful `hello-add` run above deliberately fails: its `.run` directory already
exists (`ZRYNA-C1009`, exit status 4). Output publication is **create-only**, even if the source
and arguments are unchanged.
The old module and manifest are preserved. There is no overwrite or watch flag.

After changing an argument or editing a supported expression in your local example, choose a fresh
name. For example, this invocation needs no source edit:

```bash
cargo run --locked -p zryna -- run examples/universal/add.zry --target javascript --name hello-add-again --export add --arg=i32:1 --arg=i32:2 --node /absolute/path/to/node
```

It returns `i32:3`. On a second pass through the walkthrough, choose unused names throughout.
Do not reuse an M1 bundle name for an M2 request of the same command kind either.

For personal experiments, first edit a supported expression in the checked-in example, or save
a regular UTF-8 copy of `examples/universal/add.zry` as `examples/universal/my-add.zry` using your
editor. Keep the required explicit types and `export`. Use `examples/universal/my-add.zry` as the
entrypoint in the same commands, with a fresh `--name`; no manifest edit is needed for a regular
source file beneath the existing `examples` directory. For the M2 example, keep `main.zry` and
`math.zry` together so its `./math.zry` import still resolves, and retain `--profile control-flow-v1`.
This is editing guidance, not an additional executed example.

Do not put personal source in `.zryna/out`, add a new top-level project directory, or create
symlinks/reparse points in the checkout. The [strict workspace contract](STRICT_WORKSPACE.md)
still checks file names, UTF-8 contents, layout and budgets. This repository-local walkthrough does
not use `zryna new`; the [standalone guide](STANDALONE_PROJECTS.md) documents that separate
package-authenticated path. Both paths retain validation; there is no architecture bypass.

## Work backward from a result

Try [inverse arithmetic and motion](../examples/motion/README.md) with the source checkout.
Recover the missing input in `2 + x = 4`, check it by substitution, then find the initial
velocity that lets a cart reach a given position. The example uses `control-flow-v1`
and distinguishes an unreachable target from a target with many solutions.
[Run it in your browser](https://zryna.com/guides/motion/) or use [the typed cases](../examples/motion/cases.json)
to check a program against the CLI's JSON results.

For integer equality, [solve a × x + b = c](../examples/motion/LINEAR.md) and
check a guess even when a wrapping calculation would give a false match. The
[browser lesson](https://zryna.com/guides/compute/) includes an offline client.

If the acceleration is also unknown, [fit two readings](../examples/motion/FIT.md)
to recover both quantities as reduced fractions. When a calculation needs grouping,
store each intermediate value in a typed local. See [module rejection guidance](FRONTENDS.md#reading-a-module-rejection)
for an example.

## Targets and limits

The original JavaScript run examples were checked on Linux x86-64 with Node.js 22.22.1. Their
values above are observed typed results, not copied terminal transcripts. Current native/provider
qualification is reported separately in [migration and evidence](NATIVE_PROVIDER_MIGRATION.md);
this walkthrough does not claim a passing current qualification run or Windows execution.
The authoritative [target/platform table](CLI.md#targets) documents JavaScript and core WebAssembly
on Linux/Windows. `webassembly` selects a `.wasm` module executed through Node, not a browser app.
Native object output targets Linux x86-64; native run (and therefore `all` run) requires Linux
x86-64 and the documented GNU toolchain. There is no automatic fallback on unsupported hosts.
See [the existing alternative-target commands](CLI.md#examples) and platform prerequisites before
using those targets; this walkthrough does not validate a new platform configuration.

M2 supports the documented scalar subset, not all TypeScript. Packages, general I/O, browser/WASI
integration, watch mode and editor tooling are not supplied by these examples. Exact public
`--profile data-ownership-v1` is the separately selected M3 profile; use the complete
[M3 beginner guide](M3_GETTING_STARTED.md); internal ownership tests do not enable that CLI profile
or replace its public tutorial. Consult the [roadmap](ROADMAP.md) for separate capabilities.
