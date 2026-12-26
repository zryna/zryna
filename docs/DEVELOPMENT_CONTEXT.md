# Focused development in a compiler checkout

Use the pinned runtime and a local Git checkout. Run these commands at the repository root.
They are development scripts. They leave the installed compiler and the public language unchanged.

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
Hosted routing still uses the actual pull request diff.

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
