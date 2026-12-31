# Verifying the installed Linux lifecycle test

[Issue #418](https://github.com/zryna/zryna/issues/418) tracks one conditional Rust test in
[the playground compiler](../apps/zryna-playground-compiler/tests/lifecycle.rs).
The default run must pass two tests and ignore
`authenticated_large_provider_stages_then_compiles_and_removes_owned_stage`. A second isolated
phase must run that exact name with `--ignored --exact`, pass it and filter the other two.

## Inputs

Use a trusted checkout of the verifier and a clean, complete checkout of the tested
`zryna/zryna` revision. They may be separate directories. Use the upstream Node 22.22.1
distribution and the frozen dependencies from the [repository setup](../README.md).
The archive validator checks the producer's original gzip encoding. System builds of Node
linked against other compression libraries can reject this encoding.

The two IDs must identify successful first attempts of the
[private Linux workflow](../.github/workflows/native-host-facts.yml) on the same `main`
commit. Select the completed capture first and the later execution that used that capture.
Record the full commit and tree independently of the supplied run IDs. Obtain these from
the approved candidate record and confirm them with `git rev-parse HEAD HEAD^{tree}` in
the tested checkout. An unreviewed checkout must never supply the verifier itself.

Use a short-lived read credential in `GITHUB_TOKEN` for the repository's contents, workflow
runs, checks and artifacts. Keep it out of arguments, output and logs. From the verifier
checkout, supply the following arguments in order, replacing the uppercase placeholders.

```text
node scripts/stability-gates/lifecycle-owner-verify.mjs --root ABSOLUTE_CHECKOUT --commit COMMIT --tree TREE --capture CAPTURE_ID --execute EXECUTE_ID
```

The command only reads the hosted run records and original archives. It never dispatches
jobs, executes downloaded programs, starts containers, or publishes evidence. It processes
the ZIPs in memory. Allow room for both compressed archives and expanded members. Keep
the source checkout unchanged for the duration of the check.

## What the result means

The [versioned selection](../tests/lifecycle-owner-selection-v1.json) fixes one Linux x86-64
row against the [v2 declarations](../tests/stability-required-ignored-v2.json) and pins
the producer inputs. The older [log reader](../scripts/stability-gates/required-owner-logs.mjs)
continues to reject this owner. To change an input, review its exact bytes and the effect
on both phases, then independently review the selection and its digest. Never refresh pins
from a failing run just to accept it.

The [verifier](../scripts/stability-gates/lifecycle-owner-verify.mjs) checks the following
before returning one JSON observation.

1. Compare the clean checkout, the two hosted source identities and the before/after source
   inventories. Verify both first attempts, the checks, job steps, ordering, ZIP identities,
   lengths, digests and expiration. The execution must contain the original capture byte for byte.
2. Replay the locked build records, tool and material selections, runtime, supervisor, provider
   inventory and image handoff. Compare the recorded plan with the reconstructed plan.
3. Check the two isolated phases, their named Rust results and process, mount and cleanup
   evidence. Recheck the source and archive lifetime before returning.

The run and first-attempt records must agree on identity, creation and start. The two
update times may differ by one second only when the earlier time equals the last verified
job completion. Every job must fit inside both windows. Execution cannot precede the later
capture update. Both records are read again after download. Each must retain its own times
and check suite, even if exchanging the two times would preserve the same interval.

Success means `ownerSelected: true` and `coverageCardinality: 1` for exactly that source and
`linux-x86_64`. Keep the default ignored count unchanged. A copied output, reduced ZIP,
expired run or standalone test log is insufficient for another verification. A failed check
exits with a nonzero status and produces no successful observation. Preserve the original
failure and review the mismatch before selecting any further run.

The result grants no Windows coverage, performance baseline, release approval or global
proof qualification. The [remaining stability requirements](STABILITY_EVIDENCE_PREPARATION.md)
still apply. Run the offline checks on Linux and native Windows with the following command.

```text
node --test tests/lifecycle-owner-verify.test.mjs tests/lifecycle-owner-hosted.test.mjs tests/lifecycle-owner-handoff.test.mjs tests/lifecycle-owner-phases.test.mjs tests/stability-required-owner-v2.test.mjs
```
