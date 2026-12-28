# Scoped semantic queries in a checkout

Use the pinned Node.js and Rust versions from a trusted checkout. Build the host example
once with `cargo build --locked -p zryna-driver --example semantic_context`. Select its
direct absolute executable path with `--binary`. The query launches that example from
the checkout root for `control-flow-v1` programs. It performs no Cargo build, guest execution, or network request.

On Bash, set the example path and query the scalar fixture.

```sh
binary="$PWD/target/debug/examples/semantic_context"
entry=tests/m4-fixtures/scalar-core/main.zry
node scripts/dev.mjs semantic "$entry" --binary "$binary" --symbol "$entry::add_i32"
```

On PowerShell, use `$binary = (Resolve-Path .\target\debug\examples\semantic_context.exe).Path`
and `$entry = 'tests/m4-fixtures/scalar-core/main.zry'`. The same command accepts
`--symbol "${entry}::add_i32"`.

## Read and page the graph

Omit `--symbol` for all modules and declarations in the verified closure. Use a
declaration name for all exact matches, or `path.zry::name` for one declaration.
An alias at a call site does not name the callee. For example, the entry's
`add_i32` calls `tests/m4-fixtures/scalar-core/modules/choose.zry::add_i32` even
though the source calls it through a local alias.

Module rows show checkout-relative paths and verified source hashes. Function rows
show half-open UTF-8 byte spans, a digest of the declaration bytes, scalar signatures,
entry exports, and resolved direct calls and callers. The declaration path and
name identify a row. Record bytes are deterministic on the same host for the same
checkout bytes, binary and options. The tool reads the selected source files to check
the graph and never returns or caches their contents. Compiler errors contain bounded
local diagnostics. Queries have no telemetry.

`selection` records all, unique, ambiguous or empty selection. Continue with the same
options and `--cursor` set to the previous page's `next`. Accumulate complete `items`
arrays in order until `next` is null. All pages must have the same `revision`. You may
also pass that value as `--revision`. A changed source, binary, test mapping or query
invalidates the cursor. Modified offsets, including offsets inside valid pages, reject.
Cursors are checked against the current graph and grant no access authority.

The default budget is 1500 estimated tokens. Set `--tokens 256..8192` to change it.
The estimate is the UTF-8 byte length of compact JSON plus its final LF, divided by
three and rounded up. Model tokenization and surrounding transport have different
costs. Each page includes its own estimate, and a row stays whole. If the header
or first row cannot fit, increase the budget. If the compiler's entire response exceeds
65,536 bytes, the query reports that limit and recommends full checks.

## Reuse a page and inspect edits

Keep the compact first page and its `digest` in private local memory or storage. On
Bash, the following pair records a cold page and requests its repeated result.

```sh
before=$(node scripts/dev.mjs semantic "$entry" --binary "$binary" --tokens 8192)
base=$(printf '%s' "$before" | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0)).digest)')
printf '%s' "$before" | node scripts/dev.mjs semantic "$entry" --binary "$binary" --tokens 8192 --delta "$base"
```

Repeat that final call after editing the same source closure. Retain the original
digest separately from the page you pass on standard input. A repeated result can
be marked unchanged. A smaller delta carries a base digest, result digest, new
metadata and a complete ordered item list. Integers refer to rows in the prior page.
Missing rows are deletions. A larger delta is replaced by the full current page.
A JavaScript client can apply either form with
`applySemanticDelta(previousPage, response, baseDigest)` from
`scripts/dev/semantic-page.mjs`. This verifies the base and reconstructs the exact
current page, including its digest. Use a fresh query if the comparison fails.

With an unfiltered complete baseline, pipe the page to `--impact "$base"` instead of
`--delta "$base"`. Impact compares declaration bytes, signatures and resolved edges
by declared symbol. It follows old and new verified callers within the selected
entry's closure, including consumers of removed declarations. It reports module
changes with no attributable changed declarations separately. A filtered or partial baseline,
module change, missing compiler result, ambiguous selection or unknown
ownership calls for full checks. Required checks remain the repository preflight,
M0 and all applicable hosted checks.

`evidence.declaredTests` links reviewed entrypoint-level test ownership. The scalar
fixture maps to the reviewed `tests/m4-scalar-core.test.mjs`. The M2 valid fixture maps
to `apps/zryna/tests/m2_conformance.rs` only when the current graph matches the
reviewed `tests/m2-conformance-v1.json` registry. An unavailable, changed or unbound
test loses that declaration. `evidence.execution` is
`not-observed` because this command runs no tests. Enable `--hints` on a symbol query
to include lexical test locations separately. These are leads for inspection. Static
call edges do not establish coverage or complete dynamic reachability.

To collect cold, repeated, edited full and edited delta bytes and estimates on the
fixed scalar project, run the focused test with the prebuilt example selected. It
edits only its private fixture copy and prints all four measurements.

```sh
ZRYNA_SEMANTIC_EXAMPLE="$binary" node --test tests/development-semantic.test.mjs
```

On PowerShell, set `$env:ZRYNA_SEMANTIC_EXAMPLE = $binary` before running the same
`node --test` command. The measurements account for the JSON response on that host.

The fixed-project smoke test swapped two imported aliases without changing their
call sites. On Linux x86-64 under WSL2 with Node.js 22.22.1, it recorded these
UTF-8 response sizes.

| Response | Bytes including LF | Estimated tokens |
| --- | ---: | ---: |
| Cold full page | 4,648 | 1,550 |
| Repeated unchanged page | 237 | 79 |
| Edited full page | 4,648 | 1,550 |
| Edited delta | 2,690 | 897 |
