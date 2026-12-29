# Local checkout development evaluation

Issue [#621](https://github.com/zryna/zryna/issues/621) measures the cost of gathering context and
the correctness of a small, offline edit loop. The version 1 suite has one control and four
held-out tasks. The [fixture](../tests/development-evaluation/v1/tasks.json) specifies the original
inputs, requested behavior, allowed edits, expected result vectors and diagnostic before either
context is measured. Keep all held-out observations. Changes to fixtures or scoring require a new
version before another comparison. Keep the original report when correcting an implementation
error in the scorer.

## Run the suite

Use a local checkout, Node.js 22.22.1 and matching prebuilt executables for the public compiler
and the semantic example. Use their direct absolute paths. The checkout must have the locked
dependencies available locally. Set a short system temporary root if your Windows paths reach
the platform limit. Each arm owns a private scratch directory under that root. After its commands
and context worker finish, the evaluator removes that directory. On Windows it can retry transient
sharing failures up to five times, with at most 1.5 seconds of retry delay. Unconfirmed ownership
or cleanup fails the run.

```text
node scripts/dev/evaluation.mjs --compiler ABSOLUTE_ZRYNA --semantic ABSOLUTE_SEMANTIC_CONTEXT
node --test "tests/development-evaluation*.test.mjs"
```

Replace the placeholders with drive-backed executable paths on Windows. The first command writes
one `zryna.checkout-evaluation-result.v2` JSON report to standard output. Exit 0 requires every
task's accepted result to agree with its clean build. Exit 1 records missing or differing clean-build
evidence, exit 2 reports a launch or configuration problem, and exit 130 records a handled suite
interruption. Compiler responses and context pages stay local. The report contains result values,
diagnostic codes, response sizes, digests and timing.

Rescore an original version 1 report without running the compiler or changing the samples.

```text
node scripts/dev/evaluation.mjs --rescore-evidence ABSOLUTE_VERSION_1_REPORT
```

The new report binds the original bytes with `rescoredFrom.sha256` and retains the original
attempts, timings and compiler observations. Keep both reports.

### Opt-in material-verified cohort

Run the same tasks and limits after verifying actual checkout bytes against Git blobs.

```text
node scripts/dev/evaluation.mjs --material-verified --compiler ABSOLUTE_ZRYNA --semantic ABSOLUTE_SEMANTIC_CONTEXT
```

This mode checks each candidate and independent clean checkout against the recorded Git tree
and the exact approved fixture bytes before use. A bounded reader rejects missing, altered,
aliased or unexpected files. Each arm records checkout time, verification time and the files and
bytes verified.
Fixture checks before context, proposal, typed acceptance runs and the candidate build are also
recorded. Checks performed during an attempt count toward its elapsed time. Unverified material
keeps its arm or attempt record and supplies no eligible result from those inputs.

Use `cohort` to keep new `material-verified` reports separate from the default `cold` reports.
The collector waits for both the candidate and clean checkout readers before reporting their
byte counts. If reader shutdown is unconfirmed, the check records `scratchRetained: true` and
preserves that private directory until its processes can be verified as stopped.
The material reader can warm filesystem caches. The default leaves out this readback and does
not control operating-system cache state. Keep prior observations, including timed-out commands,
with their original reports. Both cohorts use the same two attempts, 1,024-token context budget,
45-second compiler-command limit, fixed tests and score rules. A compiler reply observed after
its deadline cannot establish a passing result.

## Paired method

Each strategy starts from a fresh local checkout of the same recorded commit with identical
fixture bytes, a 1,024-token estimated response budget and two permitted attempts. The lexical
strategy reads a scoped literal response with evidence. The semantic strategy reads a scoped
caller page and uses its verified call identity. Each strategy can use the same ordered, bounded
fallback candidates on attempt two. These are fixed scripted proposals. The holdout design
separates the correctness oracles from the proposal inputs and includes a same-name decoy.
The control is reported separately.

Correctness comes from a prebuilt public compiler running the declared exports against fixed
inputs. A diagnostic task also requires the original compilation to reject with the declared
code. Additional diagnostics are retained. A pass uses every expected result from a completed
compiler invocation. A malformed reply or a process failure leaves that result unverified. A second build
from a fresh checkout loaded with the final input bytes checks whether the manifest and generated
JavaScript agree. A mismatch requires two successful builds with verified outputs. A failed,
rejected or timed-out build leaves the comparison missing. The report keeps every started attempt
and lists compiler failures even when a later attempt succeeds. It retains the interrupted child,
stale patch, unavailable context and incorrect but compiling edit.
The interrupted attempt and stale patch must leave unrelated bytes intact.

Record response UTF-8 bytes including LF and a common estimate of bytes divided by three, rounded up.
The estimate does not include the request or conversation. Record local monotonic elapsed time
and the worker's peak resident memory where available. Summaries use nearest-rank p50 and p95
with their sample counts. Attempt time covers context collection, proposal handling and acceptance
runs. Baseline diagnosis and clean-build replay have separate timings. Attempt timing excludes
checkout preparation.
Peak resident memory covers only the Node context worker. Missing compiler and whole-process-tree
metrics or billing observations have explicit reasons. Describe Linux and Windows independently
and retain the exact platform and binary identities in each report.

The comparison exercises a bounded checkout edit loop. It provides no model accuracy estimate,
provider cost, cross-host performance claim, release qualification, or claim about all programs.
Persistent-session timings from #612 and the project trace below have separate boundaries.
The runner uses public local fixtures and prebuilt explicit executables. It makes no requests
to external services and saves no credentials or private prompts.

## Project creation and update trace

Run the [#619 sample](LOCAL_PROJECT_WALKTHROUGH.md) on each host with pinned Node
and trusted executables built from the candidate revision.

```text
node scripts/dev/project-trace.mjs --compiler ABS_ZRYNA --semantic ABS_SEMANTIC_CONTEXT --checker ABS_DEVELOPMENT_CHECK
node --test tests/development-project-trace.test.mjs
```

Creation rejects reversed operands and checks the correction against four fixed cases.
The update checks five cases. The report records input identities, context bytes, token
estimates, times and failures. Failed creation leaves the update unrun. After the timed stages,
fresh checkouts rebuild and recheck each accepted source. Agreement requires matching source,
manifest and JavaScript byte digests.

Inspect each attempt's `phases` and the independent `clean.phases` before diagnosing a slow check.
They record preparation, local checkout, source staging, build, receipt readback, individual
runs and cleanup in execution order. Each duration uses the host's monotonic clock, rounded up
to milliseconds. A failed attempt includes only phases entered. No paths, arguments or command
output are collected in the timing rows. Read the failure and retention flags separately.

Keep each host's trace separate from the lexical comparison. Peak RSS covers the collector.
Exit 0 records two agreeing stages, exit 1 a failed or incomplete trace, exit 130 an interruption,
and exit 2 invalid launch inputs.

## Observed on Linux x64

One complete local run used Ubuntu 26.04 on WSL2 and Node.js 22.22.1 with compiler checkout
`6479e1c539f0b1b50ef773c75c73135937cf9594`. All four held-out tasks ran on both strategies,
and the control passed on both with one attempt each. The results below exclude the predeclared
control. Each percentile uses all seven held-out attempts for that strategy, including the
failed and interrupted attempts. With seven samples, p95 is the maximum.

| Held-out measure | Lexical | Semantic |
| --- | ---: | ---: |
| First-pass correctness | 1/4 | 1/4 |
| Final correctness | 4/4 | 4/4 |
| Clean-build agreement | 4/4 | 4/4 |
| Response bytes p50 / p95 | 739 / 746 | 1,211 / 1,216 |
| Estimated response tokens p50 / p95 | 247 / 249 | 404 / 406 |
| Context time in ms p50 / p95 | 25 / 29 | 55 / 74 |
| Attempt time in seconds p50 / p95 | 1.5 / 3.1 | 1.3 / 3.4 |
| Worker peak RSS in MiB p50 / p95 | 61 / 61 | 57 / 57 |

The lexical strategy first edited the unrelated same-name declaration. Its result passed
compilation and failed the behavior oracle. The semantic strategy resolved the imported
declaration on the first attempt. On the diagnosis task, the invalid program prevented a
verified semantic page. The same approved fallback repaired the program on the second attempt.
Both strategies recorded one interrupted child and rejected one stale patch.

The first measurement reported three of four final successes on each strategy. Its scorer
incorrectly expected the diagnosis to be the sole error. The compiler actually reported
`ZRYNA-M2009` and the required `ZRYNA-M2012`. The corrected scorer accepts the required code
alongside secondary diagnostics. The complete rerun used the same frozen tasks and oracle.
The Linux report records no observed billing, compiler/session memory or process-tree peak memory.


## Observed on Windows x64

One native run used Windows build 26300 and Node.js 22.22.1 with the same compiler checkout and
frozen tasks. The results are a version 2 rescore of the preserved report. There were no new
compiler calls or changes to the 45-second command limit.

| Held-out measure | Lexical | Semantic |
| --- | ---: | ---: |
| First-pass correctness | 1/4 | 0/4 |
| Final correctness | 4/4 | 4/4 |
| Clean builds agreeing | 3 | 4 |
| Clean-build comparisons missing | 1 | 0 |
| Clean-build mismatches observed | 0 | 0 |
| Attempts | 7 | 8 |
| Response bytes p50 / p95 | 739 / 746 | 1,211 / 1,216 |
| Estimated response tokens p50 / p95 | 247 / 249 | 404 / 406 |
| Context time in ms p50 / p95 | 76 / 116 | 58 / 1,136 |
| Attempt time in seconds p50 / p95 | 10 / 52 | 5 / 59 |
| Worker peak RSS in MiB p50 / p95 | 43 / 43 | 39 / 39 |

The compiler timed out five times across 58 calls. Both strategies needed a second attempt
on the control. The lexical control's independent clean build also timed out. In the held-out
aliased edit, the first semantic verification timed out before the successful second attempt,
and the independent lexical clean build timed out after the behavior tests passed. The lexical
strategy also produced one incorrect edit that compiled. Each strategy recorded one deliberate
interruption and one stale proposal. The version 1 report counted the two timed-out clean builds
as disagreements. Version 2 records both comparisons as missing and retains all five timeouts.
The table excludes the predeclared control. With seven or eight samples per strategy, p95 is
the maximum. These observations describe this run's correctness, cost and availability.

## Fresh paired replay on both hosts

A separate v2 run used Node.js 22.22.1 on x64 and the unchanged task suite
`ab2032dc18744dabedb4e5a0d0b7067cf7177ba8041fc4c80a21a8e5c13814cc`.
Each strategy on each host solved one of four held-out tasks on the first try
and all four within two attempts. All four results agreed with the clean build.
The separate control also agreed. These runs recorded zero compiler failures.
The earlier timeouts remain part of the history.

Each cell gives p50 / p95 across seven attempts. The p95 is the maximum here.

| Host | Strategy | Estimated tokens | Context ms | Attempt ms | Worker peak RSS KiB |
| --- | --- | ---: | ---: | ---: | ---: |
| Linux (WSL 2) | Lexical | 247 / 249 | 21.9 / 24.1 | 1333.9 / 2640.7 | 62708 / 63092 |
| Linux (WSL 2) | Semantic | 404 / 406 | 42.6 / 44.2 | 1345.3 / 2615.9 | 58184 / 58312 |
| Windows | Lexical | 247 / 249 | 66.4 / 81.1 | 6884.3 / 34263.1 | 43708 / 43828 |
| Windows | Semantic | 404 / 406 | 46.2 / 52.8 | 3261.2 / 42358.3 | 40176 / 40284 |

Each arm rejected one stale proposal and recorded one interrupted attempt.
The lexical arm also produced one wrong result. The semantic arm rejected
one source before falling back. The semantic response required more estimated
tokens on this suite. Its lower Windows median attempt time came with a higher
maximum. This sample cannot establish a general latency or billing advantage.
No provider billing, compiler memory, process-tree peak or persistent-session
measurements were collected.

## Repeat during concurrent local builds

The same task digest, two attempts, 1,024 estimated context tokens and
45-second command limit were used on both hosts. The checker required each
build result to identify the reviewed source. Each host ran ten arms,
including the two controls. Times below cover seven held-out attempts per row.

| Host | Context | First pass | Final | Agreeing clean builds | Missing comparisons | Attempt ms p50 / p95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Linux (WSL 2) | Lexical | 1/4 | 4/4 | 4 | 0 | 1629.6 / 2831.9 |
| Linux (WSL 2) | Semantic | 1/4 | 4/4 | 4 | 0 | 1350.3 / 2928.3 |
| Windows | Lexical | 1/4 | 4/4 | 3 | 1 | 8709.0 / 43368.1 |
| Windows | Semantic | 1/4 | 2/4 | 1 | 3 | 3860.8 / 56228.4 |

Linux completed without compiler failures. Windows exited with status 1.
Two clean builds and two semantic-arm executions timed out. The former
affected the lexical creation task and the semantic diagnosis task. The
latter affected creation and a cross-file edit. No completed comparison
disagreed. An attempt can span several commands, so the elapsed time of an
attempt can exceed the limit for a single command. The measurements do not
isolate the effect of concurrent work.

A separate Windows repeat started after the other local builds finished.
It used the same checkout, compiler, semantic example, tasks and limits.
The lexical arm finished three of four held-out tasks with three agreeing
clean builds. The semantic arm finished four of four with four agreeing
clean builds. Each solved one task on the first pass. Of the seven attempts
per arm, the lexical p50 / p95 was 7320.4 / 47015.6 ms and the semantic
p50 / p95 was 3666.4 / 45565.3 ms.

This repeat also exited with status 1. The first execution on a fresh
lexical creation checkout timed out on input `-2` in the second attempt.
The next input completed in about 1.9 seconds. The missing comparison
remains a failure. Running in isolation did not eliminate the timeout.
