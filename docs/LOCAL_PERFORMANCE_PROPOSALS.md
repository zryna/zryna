# Local performance proposals

This checkout client exercises [#622](https://github.com/zryna/zryna/issues/622) with one
reviewed scalar workload. It keeps the local project boundaries used by [#619](https://github.com/zryna/zryna/issues/619)
and the paired, independently checked observations used by [#621](https://github.com/zryna/zryna/issues/621).
The versioned thresholds and fixed-host controls from [#418](https://github.com/zryna/zryna/issues/418)
have their own authority. A local recommendation records a candidate for review.

## Inspect and approve before measuring

From the compiler checkout root, use pinned Node and a trusted prebuilt compiler. An exact plan
binds the checkout commit, compiler digest, client files, Node version, both portable targets,
fixed workload identities, sampling policy, thresholds and proposed transformation. The approval
fingerprint covers the whole plan. Keep the reviewed plan alongside the local trial output.

```text
node scripts/local-performance-proposal.mjs plan ABS_ZRYNA correct
node scripts/local-performance-proposal.mjs trial ABS_ZRYNA correct APPROVAL_FROM_REVIEWED_PLAN
```

Use `wrong` in both commands to run the deliberately incorrect control. Exit status zero
recommends local review, one records no recommendation, and two reports an invalid launch
or approval. The report is JSON on stdout. It records the exact positive, rejected or incomplete
status and any observed compiler diagnostic codes.

## How the candidate is selected and checked

The baseline scales an `i32` by repeating wrapping addition. Counts outside 1 through 32,768
return zero. Each baseline artifact runs a short-count and a long-count probe. The local
bottleneck prerequisite is a long-count batch at least 150 percent of the short-count batch
on both targets, with exact expected results. Only then does the client generate the scoped
candidate. The patch preserves the count guards and replaces the repeated addition with
wrapping multiplication. The incorrect control succeeds on the fresh nonnegative inputs but
returns zero for negative inputs in the separately fixed held-out workload.

The trial works in a shallow temporary clone of the exact recorded local checkout.
Before creating the sample, it checks for unexpected files and compares every checked-out
file by Git object identity with the approved revision. One isolated Node process checks
the expected tree, file lengths and bytes within a combined 40-second verification window.
It rejects links, unexpected paths and changed file identities. A missing or altered
input stops the trial. The report records the file count, byte count and checkout elapsed
time, including this read. This can warm filesystem caches before compilation. Checkout
verification counts toward the 150-second total. Each build still has a 25-second limit,
and the reported runtime measurements cover only the paired execution batches. The only
candidate write is to the single checked sample source. The unchanged oracle uses mathematical
multiplication and signed low-32-bit conversion, independent of either emitted backend.
The worker checks the public returned values and measured-loop checksum against that oracle.
The fresh and held-out inputs are disjoint. The held-out results do not direct proposal selection
or adjust timing rules. A malformed or modified patch cannot edit the oracle, budgets, tests or
resource limits. The compiler independently verifies the scalar program before artifact use.
Before measuring, the client requires the manifest to name the single approved source and its
exact baseline or candidate digest. Artifact digests are checked in the client and fresh isolated
worker. Core WebAssembly must have no host imports.

| Local rule | JavaScript and core WebAssembly |
| --- | --- |
| Pairing | Five old/new pairs per workload and target. Alternate which variant runs first. Each half uses a fresh Node process, one untimed 64-iteration warm-up and a timed 1,024-iteration batch. |
| Time | Monotonic nanoseconds covering the batch only. Candidate median at most 85 percent of the baseline on the fresh set and 90 percent on held-out. Candidate maximum may not exceed the baseline maximum on either set. |
| Memory | Node process peak RSS in KiB, separately per target and host. Candidate median at most 110 percent of baseline and candidate peak at most 131,072 KiB. The Node-managed heap limit is 64 MiB. |
| Dispersion | For each variant, maximum minus minimum may not exceed 60 percent of its median wall time or 20 percent of its median RSS. |
| Containment | 150-second trial limit, at most 25 seconds per compilation and 10 seconds per runtime child, a checkout limited to 8,192 blobs and 192 MiB, bounded streams and verified artifacts. |
| Decision | Any wrong result, unapproved identity, missing pair, unstable observations, time or memory regression ends with no recommendation. Both workloads and both targets must pass. |

RSS covers the isolated Node worker that loads and invokes a generated artifact. Timing excludes
compiler, checkout and process startup. OS cache, JIT and scheduling effects remain possible.
The local example does not pool hosts. Native code, Component Model, WASI, hosted collectors and
publication are outside this measurement boundary.

## Inspect, decline or reverse

Inspect `evidence` for per-target probe, validation and raw paired records, and `decision` for
summaries and remaining uncertainty. Compare the `patch` and `reversePatch` in the report.
The client leaves the developer's checkout unchanged. It verifies the trial directory
identity before cleanup and retries transient sharing failures. Require `cleanup` to be
`removed`. A changed identity, unconfirmed cleanup or time overrun prevents a recommendation.
If a child exceeds its deadline, the runner requests forced termination and waits up to
one second for it to close. A timeout, abnormal termination or unconfirmed compiler cleanup
leaves the private trial directory in place. The original trial failure remains visible
alongside the cleanup status. Decline by discarding the report. If the exact patch was applied
separately, verify the current candidate bytes before applying the recorded reverse patch.
Review both patches against the exact
LF sample bytes. For this sample, use `git -c core.autocrlf=false apply` with the reviewed
patch so that a host's line-ending preferences do not alter the approved bytes.
Existing edits require independent review.

Run the deterministic replay controls on Linux or Windows:

```text
node --test tests/local-performance-proposal.test.mjs
```

The controls exercise correct, deceptive, noisy, memory-regressing, incomplete and per-target
disagreeing evidence. Synthetic resource controls verify decision logic. The two explicit trial
commands above measure actual compiler-generated artifacts and replay the real incorrect control.

### Compiled negative controls

Use the same plan and trial commands with `cached` or `interrupted` in place of
`correct`. Review each plan before its own trial. Both use the guarded multiplication
source patch and declare an extra execution policy in the plan and patch. A direct
plan cannot admit either combined patch. These controls always decline review.
A refusal alone is insufficient evidence that the control worked. Require the
specific results below, a successful checkout, no trial error and confirmed removal.

- `cached` runs the compiled export directly for the fixed answers. Its candidate
  also uses a direct-mapped host cache with 2,097,152 slots. Each stores an exact
  signed value, count and artifact result. Invalid counts bypass the cache.
  Collisions replace the old record. The worker initializes the 24 MiB table
  before warm-up and checks the returned values against the uncached export.
  The timed loop exercises the cache and its checksum must still match the
  independent oracle. Inspect cache bytes, hits, misses, collisions and bypasses
  alongside measured peak RSS. Require `memory-regression` on both workloads for
  each target. This measures the cost of host memoization, including its resident
  table. The WebAssembly artifact still has no imported memory.
- `interrupted` runs the full validation, then the fifth candidate in each
  workload executes its batch. It returns a completion receipt containing the
  workload, artifact digest, answers and checksum, then exits with code 86
  without a timing or RSS sample. The observer checks the exact receipt against
  the independent oracle. An early exit with the same code is an error.
  The observer retains the first four pairs, final baseline and interruption.
  The fifth candidate has no observation. Require `insufficient-pairs` for both
  workloads and targets. Other exits, unexpected output or unconfirmed cleanup
  remain errors.

Both strategies are local to fresh workers. Roll back by discarding the run and
using direct execution again. The recorded reverse patch restores the source.
No decision changes the five-pair rule or any existing time or RSS limit.

### Optional measured scorer control

On x64 Linux or Windows, set the environment variable `ZRYNA_TEST_PROPOSAL_RSS` to `1` and run
`node --test tests/local-performance-proposal-rss.test.mjs` with the pinned Node. The versioned
fixture pairs fresh workers on independent arithmetic inputs. The candidate worker
writes to a fixed 24 MiB buffer and retains it during its batch, with a 32 MiB managed
heap limit per worker. The test checks the exact answers and batch checksum, forwards
observed peak RSS and elapsed time to the existing JavaScript decision cell, and also
exercises a declared synthetic child exit that reports no candidate half. The other
target supplies no observations.

A measured result requires both workloads to report `memory-regression` and the declared
missing half to report `insufficient-pairs`. If the probe, memory ceiling, or observed
ratios cannot establish the result, the test is marked inconclusive. This is a test
of the scorer with a bounded memory-consuming workload. It supplies no
compiler-generated, WebAssembly, or candidate approval evidence.

## Measured local example

One local x64 run with Node.js 22.22.1 on each host checked 6,538 checkout
files before building. The table shows held-out medians for five paired
measurements of each 1,024-iteration batch. Times exclude startup and compilation.

| Host | Target | Baseline ms | Candidate ms | Baseline RSS KiB | Candidate RSS KiB |
| --- | --- | ---: | ---: | ---: | ---: |
| Linux (WSL 2) | JavaScript | 377.67 | 3.62 | 58924 | 57988 |
| Linux (WSL 2) | WebAssembly | 226.43 | 2.45 | 59052 | 56108 |
| Windows | JavaScript | 370.65 | 2.70 | 39312 | 38668 |
| Windows | WebAssembly | 230.61 | 2.22 | 39312 | 38532 |

The multiplication candidate met the local limits on both workloads for both
targets. The incorrect candidate passed the fresh set and failed the held-out
negative inputs on each target and host. It received no recommendation.
All four completed trials confirmed cleanup. No candidate was applied.

Earlier Windows attempts hit time limits during baseline compilation or
checkout verification. Several failed to confirm cleanup. The final checkout
reader checks file identities and contents in one process within the combined
40-second verification budget. It retains the 25-second compilation limit
and 150-second trial limit. These measurements cover one scalar workload.
They cannot establish compiler throughput or release qualification.

## Repeat under load

A second pair of x64 runs used the same workload hashes on both hosts while
other local checks were running. Each host approved its plan before sampling.
The correct patch produced the expected values on both targets. On Linux the
held-out JavaScript samples exceeded the dispersion limit. On Windows the
fresh WebAssembly samples exceeded it. Each of the other target and workload
pairs met its local budget. Both hosts therefore reported
`no-recommendation` for the patch as a whole.

Both hosts also rejected the deliberately incorrect patch on both targets.
All four trials reported successful cleanup. No patch was applied. The
repeat illustrates why a low median alone cannot qualify a change.
