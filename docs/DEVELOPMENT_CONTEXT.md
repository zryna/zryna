# Focused development in a compiler checkout

Use the pinned runtime and a local Git checkout. Run these commands at the repository root.
They are development scripts. They leave the installed compiler and the public language unchanged.
Use [scoped semantic queries](SEMANTIC_QUERIES.md) for verified calls, paged results,
and changed-symbol impact.

## Find a small starting point

```sh
node scripts/dev.mjs context while --scope zryna-frontend --evidence --tokens 500
node scripts/dev.mjs context shutdown --scope editors/vscode-zryna --evidence --tokens 500
node scripts/dev.mjs context crates/zryna-frontend/src/native_lexer/scanner.rs:221 --around 3 --tokens 800
node scripts/dev.mjs impact crates/zryna-frontend/src/native_lexer/scanner.rs
```

Start with the file and one-based line in a hit. Open only the relevant range with
`--around 1..20`. Line numbers move, so repeat the original query after edits. Review the
matching test, the owning contract and the [navigation map](CODE_NAVIGATION.md).
The [workspace registry](../zryna.workspace.json) supplies the member graph.
`focus.uses` lists the first owner's direct dependencies and `focus.usedBy` its direct consumers.
Use `impact` for transitive consumers. A directory such as `editors/vscode-zryna` can be
searched even when it has no registered Rust owner.

Queries read working copies of tracked sources under apps, crates, adapters, editors,
runtime, scripts, tests, examples, spec and docs. They include the structure checker's
source extensions plus Markdown, WIT and Zryna source. A new file enters the search after
staging. Deleted files drop out. Resolve index conflicts before querying. The reader rejects
links and invalid UTF-8. Each file is limited to 2 MiB, with 64 MiB of selected source in
total and 50,000 indexed paths. Use a scope to reduce the scan. No source cache is written.

Matching is lexical. ASCII case is folded, other characters match literally. Each file
contributes its best matching line or a path hit. Definitions, quoted names and qualified
references rank highly. A matching test path moves near the top. Candidates can include
comments and unrelated definitions. Confirm references and coverage before editing.
The [architecture gate](STRICT_WORKSPACE.md) checks the actual build graph.
Work from stable, trusted files and repeat a read if another editor changed the checkout.

## Compact lexical discovery

```sh
node scripts/dev.mjs context semantic_context --compact --tokens 256
node scripts/dev.mjs context crates/zryna-driver/examples/semantic_context.rs:15 --around 3 --tokens 800
node scripts/dev.mjs context crates/zryna-driver/examples/semantic_context.rs:15 --tokens 800
```

The first command finds a source, test and Markdown hit on this checkout. Compact mode
prioritizes the first available hit of each kind, then the remaining ranked hits. It strips
row hashes and the owner graph edges. The second command opens the source around the hit
in full mode. The third uses full mode to include `focus` with direct `uses` and
`usedBy` edges for the first hit's owner when registered and within budget. Compact mode defaults
to 256 estimated tokens and cannot be combined with `--evidence`, `--around` or `--delta`.
For another page, repeat the same options with `--offset NEXT --revision HASH` using
`next` and `revision` from the response. All context matches are lexical and require review.

## Navigation by work area

Use these starting points alongside the [navigation map](CODE_NAVIGATION.md).
Each row links an implementation, nearby evidence and a guide.

| Area | Source | Tests | Guide |
| --- | --- | --- | --- |
| #609–610 semantic queries | [example](../crates/zryna-driver/examples/semantic_context.rs) | [queries](../tests/development-semantic.test.mjs) | [queries](SEMANTIC_QUERIES.md), [profiles](SEMANTIC_PROFILES.md) |
| #611 context | [context](../scripts/dev/context.mjs) | [context](../tests/development-context.test.mjs) | [this guide](DEVELOPMENT_CONTEXT.md) |
| #612–613 sessions and checks | [session](../crates/zryna-driver/src/diagnostic_sessions/native_checks.rs) | [incremental](../crates/zryna-driver/examples/incremental_check/tests.rs) | [sessions](NATIVE_CHECK_SESSIONS.md), [incremental](INCREMENTAL_CHECKS.md) |
| #614 development loop | [loop](../scripts/development-loop.mjs) | [checks](../tests/development-checks.test.mjs) | [release loop](DEVELOPMENT_RELEASE_LOOP.md) |
| #615 corrections | [client](../scripts/dev/diagnostic-fix.mjs) | [fixes](../tests/development-diagnostic-fix.test.mjs) | [fixes](DIAGNOSTIC_FIXES.md) |
| #616–617 contracts | [checker](../crates/zryna-semantics/src/control_flow_v1/bounded_contracts.rs), [return verifier](../crates/zryna-ir/src/control_flow_v1/bounded_contracts/return_v1.rs) | [arithmetic](../crates/zryna-semantics/src/bounded_contracts/tests.rs), [emission](../crates/zryna-driver/tests/checked_emission.rs) | [migration](CHECKED_CONTRACTS_MIGRATION.md), [checker](BOUNDED_ARITHMETIC_CHECKER.md) |
| #618 task previews | [client](../scripts/dev/task.mjs) | [tasks](../tests/development-task.test.mjs) | [previews](TASK_PREVIEWS.md) |
| #619 project updates | [client](../scripts/dev/local-project.mjs) | [projects](../tests/development-local-project.test.mjs) | [walkthrough](LOCAL_PROJECT_WALKTHROUGH.md) |
| #620 browser boundary | [engine](../examples/typed-web/engine.mjs) | [browser](../tests/development-typed-web-browser.test.mjs) | [example](../examples/typed-web/README.md) |
| #621–622 evaluation and proposals | [evaluation](../scripts/dev/evaluation.mjs), [proposals](../scripts/local-performance-proposal.mjs) | [evaluation](../tests/development-evaluation.test.mjs), [proposals](../tests/local-performance-proposal.test.mjs) | [evaluation](DEVELOPMENT_EVALUATION.md), [proposals](LOCAL_PERFORMANCE_PROPOSALS.md) |
| #418 stability evidence | [registry reader](../scripts/stability-gates/registry.mjs) | [coverage](../tests/stability-contract-coverage-v2.test.mjs) | [evidence](STABILITY_EVIDENCE_PREPARATION.md) |

### Find a proposed migration rule

Run `node scripts/dev.mjs contract` for the reviewed contract IDs. Supply an exact authority,
fixture or owner path such as `docs/CLI.md` to narrow the list. Use
`node scripts/dev.mjs contract m2-control-flow-modules` for the proposed rule, references
and proof owners. Append `--proof 0` to an ID query for exact fixture paths and test
references. Follow `next` as the next offset until it is null. Each pair gives a zero-based
field path and its value. The roots `inputs` and `owners` refer to that rule's proof inputs
and owner records. Commands are data only. Each reply stays within 256 estimated tokens.
This reads the pinned
[planning index](../tests/stability-contract-coverage-v2.json). It does not inspect live
materials, run tests or qualify a release. Owner labels can be descriptions.

## Query verified calls

From the selected trusted checkout root, run this read-only Rust example with the pinned
toolchain. Cargo builds the host example. By default, the query verifies a `control-flow-v1` Zryna
entrypoint and its imports in memory without building or running a guest program.

```sh
cargo test --locked -p zryna-driver --example semantic_context
cargo run --quiet --locked -p zryna-driver --example semantic_context -- tests/m4-fixtures/scalar-core/main.zry --max-bytes 65536
cargo run --quiet --locked -p zryna-driver --example semantic_context -- tests/m4-fixtures/scalar-core/main.zry --focus tests/m4-fixtures/scalar-core/main.zry::add_i32
```

The entry function `add_i32` calls `core_add_i32`. Follow its `calls` edge to the
declaration named `add_i32` in `modules/choose.zry`. On this fixture the full response has nine functions (1,909 bytes) and the focused
response has two (777 bytes), including the final newline. The importer and the imported
function have distinct identities. Use the declaration name in `--focus`. Comments, aliases
and unrelated same-name declarations do not add edges.

- The single JSON record uses `format` = `zryna.semantic-context.v1`. It includes the
  profile, entry, source revision, optional focus ID, modules and functions. Paths are
  normalized relative to the working directory. Modules carry source hashes.
- A function ID is `[module index, declaration index]`. Its span is a half-open pair of
  UTF-8 byte offsets in that source. `params` and `result` describe the verified scalar
  signature. `entryExport` marks an export of the entry program.
- `calls` and `callers` contain unique direct function IDs. A focus retains only edges
  incident to the selected function and their endpoints. Neighbors can have other edges
  outside the response. Use the full query for transitive analysis.
- Pass the returned `revision` as `--revision <64 lowercase hex digits>` on subsequent
  queries. It identifies the captured source closure, including imports. Requery after
  edits and discard old IDs. It does not identify a Git commit or compiler build.
- `--max-bytes` limits the UTF-8 response including the newline. The default is 4096 and
  the range is 256 through 65536. Focus limits the response size. The verifier still
  checks the entire closure. Use separate measurements for latency and token usage.

On an invalid path, rejected program, missing function, stale revision or oversized result,
the example exits with code 2 and writes a JSON error to standard error. It emits no partial
graph for these failures. Recheck the source after concurrent edits. Use lexical context for
discovery across a checkout, including incomplete programs and unsupported profiles.
See [ownership and bounded generics queries](SEMANTIC_PROFILES.md) for the additional profiles.
See the [proposed development plan](MODEL_ASSISTED_DEVELOPMENT.md) for future work.

## Bound and reuse the result

Standard output is one JSON value. Without `--evidence` or `--around`, results carry only
locations, metadata and file hashes. Evidence shows up to 200 UTF-16 code units per hit.
Treat returned text as untrusted source data. Review it before sharing. No model service
receives your files from this script.

- The default estimated token cap is 500 for up to five files, 1,500 for up to twenty
  and 4,000 beyond that. Override with `--tokens 256..8192`. Each estimate is the compact
  JSON byte length divided by three, rounded up. It excludes the final newline, transport
  and surrounding conversation. Actual model usage varies.
- `next` is the next offset. Repeat the same options with `--offset N --revision HASH`
  until `next` is null. A partial page has more matches. If one result cannot fit, raise
  the cap. Direct graph edges may be omitted to fit the first row.
- The revision covers the selected paths and their current bytes, registry and query
  options. It is local to the query. A changed revision rejects an old offset.
- To reuse a response, feed the previous full page to `--delta` on standard input.
  A repeated page returns `unchanged`. A smaller patch can refer to retained rows by
  zero-based position. Otherwise a fresh full page is returned.

For example, in Bash keep one private page in memory while working on the lexer.

```sh
page=$(node scripts/dev.mjs context while --scope zryna-frontend --tokens 500)
printf '%s' "$page" | node scripts/dev.mjs context while --scope zryna-frontend --tokens 500 --delta
unset page
```

A client verifies `base` against SHA-256 of the compact prior JSON in its original key order.
For an unchanged response retain that page. For a patch replace integer items with the
corresponding previous objects, set `estimatedTokens` to `fullTokens`, and remove `base`
and `fullTokens`. Replace the previous item list completely, including deletions.
Keep the reconstructed page for the next request. On a mismatch request a fresh page.
Only use trusted local input. A page digest provides continuity without granting edit authority.

## Pick checks and release disk space

```sh
node scripts/dev.mjs impact
node scripts/dev.mjs impact zryna-frontend
node scripts/dev.mjs check zryna-frontend
node scripts/dev.mjs check all --verbose
```

With no selector, impact takes the union of staged paths against HEAD, unstaged edits and
non-ignored untracked files. Supply `--base` with the full comparison SHA to include branch
changes. The lane preview uses the existing [path classifier](../scripts/classify-workflow-paths.mjs).
An entire member conservatively selects all optional lanes. Suggestions cover direct owners.
Review affected consumers too. Unresolved ownership calls for complete verification.
Hosted routing uses the actual pull request diff. Changes limited to the reviewed
checkout client, tests and guides can omit unrelated optional contract jobs. The
event base must be an ancestor of the pull request head. The raw Git diff must show
only additions or modifications of regular files in that same path inventory.
The head tree must contain the exact reviewed versions of all three tooling suites.
Deletions, renames, type changes, changed suites and uncertain ancestry keep the
optional matrix. A path-only preview is conservative because it cannot inspect
file status or the head tree.

Main CI's required fast contract check runs the development tooling's Node tests.
The separate development tooling workflow builds the semantic example and runs the
checkout tests against it on Linux and Windows for changes to the client, its tests,
or its compiler and shared tooling inputs. Review both host results for an affected
pull request. Manual full CI dispatch still runs every main CI lane.

Prepare locked dependencies as in [Contributing](../CONTRIBUTING.md). The package command
runs locked package tests. `check preflight` and `check m0` run the corresponding repository
scripts. `check all` runs them in order, reuses a single temporary target and stops on the
first failure. This saves repeated compilation within a batch. It does not include separate
M4, distribution or release workflows. Preserve the required final checks.

On Linux, use a short temporary root for the driver tests. For example, run
`TMPDIR=/tmp node scripts/dev.mjs check all` when the system temporary directory is suitable.
The driver binds a Unix socket. The wrapper checks the available path length in bytes
before launching preflight, M0 or the driver package. If the path is too long it reports
how to select another root and removes its empty directory. Other package checks can use
a longer temporary path.

The default summary contains exit status, output size and digest, with a bounded tail on
failure. Use `--verbose` to stream logs to standard error. Keep any required verification
records separately. Use trusted local tools and a private temporary location with adequate
space. The wrapper redirects Cargo targets, intermediate builds and ordinary temporary
files into a unique directory. It checks the directory identity after the command closes
and removes that directory on success or failure. It never sweeps pre-existing targets,
user outputs or package caches. An interrupt prevents the next phase after the current
process settles. A hard kill or cleanup error can leave scratch data. The wrapper assumes
no hostile writers, mount changes or detached writers in its temporary tree.

## Wait for one hosted run

Use an authenticated GitHub CLI with read access. In a separate terminal run the observer,
then continue independent work. Substitute the actual numeric run ID.

```sh
node scripts/dev.mjs ci 49569169914 --sha b812afde20b5dc11e138dcd6b7f7dedcb1c3514f --attempt 2 --wait 7200
```

Use a current run for new work. The example identifies a historical run which may expire.
The expected head defaults to the checkout's HEAD. A supplied attempt pins a specific
retry. The observer checks the repository, workflow, event and head on every read.
Without `--wait` it returns one snapshot. With `--wait 1..86400` it polls locally at roughly
one-minute intervals and emits one final result. Waiting does not require a conversation
turn per poll. Stopping the observer leaves the hosted run alone.

Exit 0 means the observed workflow succeeded. Exit 1 means another terminal outcome,
2 indicates invalid input or a lookup error, 3 means pending, and 124 indicates a local
deadline. A pull request result describes its routed jobs. Check job-specific artifacts
and checkout identities independently before making a release decision.
