# Development check, watch and clean comparison

Status **checkout-only example for interface review**. This is the development policy in
[#614](https://github.com/zryna/zryna/issues/614). The compiler driver owns semantic checking,
verified IR, artifact construction and typed execution. The publication and distribution
qualification gates continue to own release approval and external changes.

## Check a saved source tree

Run from the compiler checkout root, with the repository-pinned Node and absolute paths to
trusted, locally built tools. Build the [cold checker](NATIVE_CHECK_SESSIONS.md) with
`cargo build --locked -p zryna-driver --example development_check`.

```text
node scripts/development-loop.mjs check tests/m2-fixtures/valid/main.zry --scope tests/m2-fixtures/valid --checker ABS_CHECKER
node scripts/development-loop.mjs watch tests/m2-fixtures/valid/main.zry --scope tests/m2-fixtures/valid --checker ABS_CHECKER
```

Select one directory containing the complete saved `.zry` import closure. Watch captures
saved source bytes at a bounded poll interval, defaults to fresh native checks, and reports
each observed change as pending before the corresponding current result. Older in-flight
checks can finish without replacing the current result. Edits that fail admission report
current diagnostics with a null graph. The accepted graph is scoped to the selected directory.
The check-only forms require only the checker and never call build or run.

Set `--incremental ABS_INCREMENTAL_CHECKER` to opt in to the [#613](https://github.com/zryna/zryna/issues/613)
persistent checkout example, built with
`cargo build --locked -p zryna-driver --example incremental_check` when available. Its
revision-bound report owns the rechecked and reused facts. The client binds each reply to the
requested revision and suppresses results overtaken by saved edits. A failed warm request yields
unavailable. Fresh checks remain available through the default invocation. This example measures
neither release performance nor resource qualification under
[#418](https://github.com/zryna/zryna/issues/418).

The newline-delimited JSON events include `pending`, `checked`, `unavailable` and `cancelled`.
`checked` carries the client revision, acceptance and the authoritative native report. The watch
scope admits at most 512 directory entries, 16 path segments and 8 MiB of saved source. Links and
special paths reject capture. Polling defaults to 250 ms. `--interval` admits 50–2000 ms. Polling
can coalesce intermediate saves before it next captures them. The supported model is one saved
source directory and a fixed checkout for each session.

## Opt in to scalar restart

Provide one host-admitted target, a trusted compiler and an explicit scalar export. Repeat
`--arg i32:DECIMAL` or `--arg bool:true` for up to eight typed arguments.

```text
node scripts/development-loop.mjs watch tests/m2-fixtures/valid/main.zry --scope tests/m2-fixtures/valid --checker ABS_CHECKER --restart javascript --compiler ABS_ZRYNA --export addWrapsMaximum --arg i32:1 --arg i32:2
```

For restart the client creates a bounded private checkout copy with at most 8,192 tracked files
and 192 MiB of tracked input outside the selected scope. It overlays the saved source snapshot
there, checks the exact copied graph, then asks the compiler for one typed invocation. This
snapshot covers the source import closure. Keep compiler inputs outside the selected scope fixed
for the lifetime of the watch. The client accepts an observation only when the run manifest binds
it to the checked graph and the watched revision is still current.

One invocation runs at a time. File changes invalidate its currentness. The client drains and
reaps the previous invocation through the compiler's bounded target lifecycle before another can
start. Stop watch with Ctrl+C. A local client can opt into `--stdin-stop` and send `stop` followed
by LF or close its input. Cancellation stops admission, drains any active invocation, and emits
`cancelled` after the child completes. A failed start or typed invocation reports `restart-failed`
and a later valid edit can recover. When compiler cleanup is unconfirmed, the loop stops and
retains its private checkout and any remaining output. Temporary bundles from confirmed runs
are local, create-only, validated, and consumed by the example. The example supports
one-shot scalar exports. Long-lived services, connections, arbitrary capabilities and deployment
require separate lifecycle owners.

## Compare clean release inputs

Choose two independent, clean Git checkouts of the same exact commit. For a newly created
worktree, first run `git status --porcelain=v1 --untracked-files=all` in that worktree and
require empty output. This lets Git refresh its index after checkout, which can take longer
on Windows than a normal status check. The comparison separately checks both roots before
and after execution with optional Git writes disabled and a 15-second limit per Git command.

Run this command from the first checkout and select the absolute root of the second.
The comparison launches fresh compiler invocations from both roots. The development report
is checked separately from the build and supplies no build inputs. It compares the development report
with an independent cold check, compares clean manifest and artifact bytes, and observes typed
execution on each selected target. A rejected source must produce corresponding clean build
rejections and no typed run.

```text
node ABS_SCRIPTS/development-loop.mjs compare tests/m2-fixtures/valid/main.zry --scope tests/m2-fixtures/valid --checker ABS_CHECKER --compiler ABS_ZRYNA --clean-root ABS_SECOND_CHECKOUT --target all --export addWrapsMaximum --arg i32:2147483647 --arg i32:1
```

| Host | Explicit watch restart | Clean comparison |
| --- | --- | --- |
| Linux x86-64 | JavaScript, core WebAssembly, or native with the admitted GNU toolchain | One portable target, native, or `all` |
| Windows x64 | JavaScript or core WebAssembly | One portable target per comparison. Native execution and `all` execution remain outside this matrix. |

Both modes are restricted to the native frontend and `control-flow-v1` ordinary scalar exports.
Component, WASI, browser execution, foreign libraries and other profiles have separate support
contracts. Identical outputs are local evidence for this invocation and revision. The independent
[#606](https://github.com/zryna/zryna/issues/606) qualification and publication boundary still
applies.

## Replay

The development tooling workflow tests both examples, builds both checkers and the
compiler, then runs this replay on Linux and Windows. Each job uses its own checkout
and build directory. Check both host results when changing this loop. The replay
does not produce release artifacts or authorize publication.

Run the repository-pinned Node from the checkout root on Linux or Windows:

```text
node tests/development-loop-replay.mjs ABS_CHECKER ABS_ZRYNA [ABS_INCREMENTAL_CHECKER]
```

The replay uses real saved edits, independent cold checks, failed restart, recovery, checked
stop and cancellation. It creates detached worktrees of the existing revision to compare clean
builds independently. Each fixture Git operation has a 60-second limit. The replay checks
that a new untracked file still blocks comparison after setup. It removes verified worktrees
after success and retains the private directory if an operation cannot be confirmed. Passing the third executable
also exercises persistent checks and verifies reported incremental work.
