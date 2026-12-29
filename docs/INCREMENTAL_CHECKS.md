# Opt-in incremental control-flow checks

The source checkout provides an experimental function-body cache for check-only
`control-flow-v1` revisions. The normal native checker, editor and release commands
keep their established policies. The experiment emits no artifact and resolves no
runtime or backend. One trusted root and one compiler process own a cache.

## What a body depends on

Before each lookup, the driver captures the current source closure below that root.
The native parser and driver verify the complete protocol-v3 snapshot. Semantics
recollects signatures, resolves imports, and checks module reachability and entry
exports using the current syntax. The cache key includes the following inputs.

- The source entry and project topology. This includes ordered module paths and
  declaration identities, export visibility, import spellings and bindings, and
  the newly resolved callable map. Renaming or deleting a module, moving a declaration,
  or changing an import can invalidate the entire cache.
- The exact UTF-8 bytes of the function declaration, including its signature and
  body. Position changes outside that declaration do not invalidate the bytes.
- The exact ordered parameter and result types of each direct callee previously
  resolved and successfully checked for that body. A body-only callee edit does
  not invalidate its callers. A signature change invalidates direct callers even
  when the caller declaration has not changed. A transitive caller may reuse its
  body when its own direct dependencies retain their signatures.
- The versioned native reader, driver and semantic compiler versions, host platform,
  the fixed `control-flow-v1` profile and the `check` target. There is no persistent
  cache or tool override, so cache contents cannot cross a process or workspace.

A hit skips semantic body lowering. It checks record integrity and translates every
retained position into a validated span in the current source map. Semantic call
budgets and cycle/depth checks are replayed on the complete graph. The existing
whole-program IR verifier still runs for every accepted revision. Accepted IR is
compared using a fingerprint of its canonical projection, including all operations,
control flow, resolved calls, source coordinates, and types. Public signatures come
from the verified ABI and function views. The driver revalidates the source closure
before returning the result or committing the next cache.

Uncertain, missing, over-budget and corrupt entries cause fresh body lowering.
Failed source and compiler checks discard retained entries. Unsupported profile or
target requests also discard entries and return the same rejection as a cold check.
Older workspace or document revisions are rejected before they can replace the
current cache. A single cache retains at most 512 functions and 4 MiB of charged
storage. Preparing the next successful set can temporarily retain two such sets.
Only entries validated on the current successful revision can survive to the next
one. Closing the client drops the cache. Open overlays, native source capture,
the current IR and query responses have their own existing check bounds.

## Run and compare

Build the example from the repository with `cargo build --locked -p zryna-driver --example incremental_check`.
Run it from the trusted workspace directory using one of `--cold`, `--warm`, or
`--compare`. Send one JSON object per line to stdin.

```json
{"revision":1,"entry":"src/main.zry","documents":[{"path":"src/main.zry","text":"export function main(): i32 { return 1; }\n","version":1}]}
```

Omit `documents` to use saved files only. The optional `profile` and `target` fields
default to `control-flow-v1` and `check`. Every line emits one result with normalized
diagnostics and graph facts, observed rechecked and reused function identities,
public signatures, the accepted IR fingerprint, charged retained bytes and elapsed
microseconds. Source rejection uses the same diagnostic report shape and has no
accepted IR. An invalid profile or target returns a terminal error on that line.
Compare mode uses independently captured warm and cold closures and a fresh body/cache
path. Both results must carry the same authenticated `source_revision` before the example
compares normalized results, public signatures and accepted IR fingerprints. Different
identities yield `source-changed`. Missing identities yield `source-unconfirmed`, except
for comparable request rejections that precede source capture. Both unscored outcomes
return `matched: null` and are counted separately from incorrect reuse. The mode exits
with status 1 if any comparison differs or cannot be scored and 2 for a transport or
startup failure.

## Repeatable measurement

Build with the repository pin and record the revision, platform, profile, and build
options. Use the same binary and input for separate cold and warm processes. Run the
following from a Linux checkout with the default Cargo target directory.

```sh
ROOT="$PWD"
WORK="$(mktemp -d)"
RUNNER="$ROOT/target/debug/examples/incremental_check"
BENCH="$ROOT/crates/zryna-driver/examples/incremental_check/benchmark.mjs"
mkdir "$WORK/workspace"
node "$BENCH" --requests > "$WORK/revisions.ndjson"
(
  cd "$WORK/workspace"
  /usr/bin/time -f '%M' -o ../cold.peak-kib "$RUNNER" --cold < ../revisions.ndjson > ../cold.ndjson
  /usr/bin/time -f '%M' -o ../warm.peak-kib "$RUNNER" --warm < ../revisions.ndjson > ../warm.ndjson
  "$RUNNER" --compare < ../revisions.ndjson > ../compare.ndjson
)
node "$BENCH" --summarize < "$WORK/cold.ndjson"
node "$BENCH" --summarize < "$WORK/warm.ndjson"
node "$BENCH" --summarize < "$WORK/compare.ndjson"
```

The workload uses 60 revisions with one edited callee among 66 functions and
periodically shifts otherwise unchanged source spans. The summaries separate the
first revision from edit latency. They record the edit median and p95, bodies
reused, peak charged cache bytes, comparison mismatches and the subset that
attempted reuse. Source changes and unconfirmed source identities are counted
separately. Linux `time` records process peak RSS in
KiB. For Windows, redirect the same streams through `Start-Process -PassThru` and
observe `PeakWorkingSet64` before disposing the process handle, reporting bytes.
Run each mode in a separate process and preserve the raw measurements. Timings
include source capture, parsing, verification and reporting, but exclude process
startup and input decoding. The experiment does not choose a production policy.

### Linux observation

Three runs on x86-64 WSL2 Linux with Rust 1.97.1 used the unoptimized dev profile
with debug information disabled. Each run reused 3,835 function bodies and retained
at most 131,836 charged bytes. All 180 compared revisions matched and none reported
incorrect reuse.

| Mode | Edit median across runs | Edit p95 across runs | Process peak RSS across runs |
| --- | ---: | ---: | ---: |
| Cold | 26.3–29.8 ms | 33.5–39.0 ms | 7,424–7,684 KiB |
| Warm | 28.2–38.1 ms | 36.0–45.7 ms | 7,700–7,800 KiB |

Warm checks took longer in each paired run. This sample keeps incremental reuse
opt-in. Windows measurement and release-profile timing remain separate evidence.

Focused coverage is available with `cargo test --locked -p zryna-semantics --lib control_flow_v1`
and `cargo test --locked -p zryna-driver --lib native_checks`.

### Windows observation

Three native x86-64 Windows runs at `3cef41580cba4bb8635dec9b24751cb3147d406d`
used the same 60-revision sequence in the unoptimized dev profile with debug
information and incremental compilation disabled.
Each comparison reused 3,835 bodies, with no reported mismatch or incorrect reuse.
The peak reported cache charge was 131,836 bytes. The following values are per-run
medians and p95 across the 59 edits after the first request. Peak working set is
the maximum recorded by the host while observing each child.

| Trial | Cold median / p95 (ms) | Warm median / p95 (ms) | Cold / warm peak working set (bytes) |
| --- | --- | --- | --- |
| 1 | 26.211 / 30.610 | 31.222 / 37.516 | 10,715,136 / 9,691,136 |
| 2 | 35.602 / 47.325 | 31.451 / 40.678 | 9,670,656 / 9,719,808 |
| 3 | 45.549 / 51.198 | 53.362 / 61.029 | 9,482,240 / 9,494,528 |

The second trial started with warm mode. Other local tests were active during these
observations. Only one pair improved the median. These data do not justify enabling
reuse by default or comparing release performance across hosts.
