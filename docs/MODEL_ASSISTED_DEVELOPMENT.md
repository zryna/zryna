# Model-assisted development

[Tracking issue #608](https://github.com/zryna/zryna/issues/608) tracks the work below.
The [delivery roadmap](ROADMAP.md) owns the release sequence. Checkout experiments add no release
prerequisite or supported target. Start with the [source and test map](DEVELOPMENT_CONTEXT.md#navigation-by-work-area).
Use [compact search](DEVELOPMENT_CONTEXT.md#compact-lexical-discovery) to find candidate locations and
the [Semantic Context Graph](DEVELOPMENT_CONTEXT.md#query-verified-calls) to check actual call relationships.
Use the linked issues for acceptance tests, dependencies and current progress.

## What each stage must establish

The owner column names the component responsible for verification. The dependency column lists
prior work and contracts to coordinate. Independent branches can proceed once their inputs are ready.

| Work | Owner | Depends on | Evidence before adoption |
| --- | --- | --- | --- |
| [#609 Build a verified Semantic Context Graph for control-flow programs](https://github.com/zryna/zryna/issues/609) | Driver | Existing verified program | Resolve aliases and emit bounded source, signature and call records. |
| [#610 Extend semantic queries to ownership and bounded generics](https://github.com/zryna/zryna/issues/610) | Profile owners | #609, #416 | Check ownership and generic facts against each supported profile. Reject unsupported profiles. |
| [#611 Serve compact semantic context, impact and test evidence](https://github.com/zryna/zryna/issues/611) | Development tools | #609, #601 | Budget results and label compiler facts, candidate impact and actual test evidence separately. |
| [#612 Share a persistent native compiler session between editor and development checks](https://github.com/zryna/zryna/issues/612) | Driver and editor | #609, #363, #382, #408, #464 | Share a versioned session across checks. Cancel stale requests and bound retained state. |
| [#613 Recheck changed functions and invalidate dependent compiler results](https://github.com/zryna/zryna/issues/613) | Driver | #612, #609 | Invalidate changed declarations and consumers. Compare every result with a fresh check. |
| [#614 Separate fast development feedback from reproducible release builds](https://github.com/zryna/zryna/issues/614) | Build and release | #613, #418, #606 | Keep rapid checks and clean builds on the same semantics. Prevent session state entering releases. |
| [#615 Add revision-bound diagnostic fixes with verified patch previews](https://github.com/zryna/zryna/issues/615) | Diagnostics and editor | #609, #612, #169, #408 | Preview edits against the expected revision. Recheck changed code and discard stale fixes. |
| [#616 Specify checked preconditions, postconditions and invariants](https://github.com/zryna/zryna/issues/616) | Language specification | #169, #425, #418 | Define contract scope, overflow rules, unknown results and compatibility before enabling syntax. |
| [#617 Check bounded arithmetic obligations and report concrete counterexamples](https://github.com/zryna/zryna/issues/617) | Verifier | #616, #615 | Report a checked result, a reproducible counterexample or an explicit unknown within limits. |
| [#618 Generate inspectable task prompts from requirements and compiler facts](https://github.com/zryna/zryna/issues/618) | Development tools | #611, #609 | Turn requirements and verified context into reviewable prompts with source references and redaction. |
| [#619 Plan and verify project creation and updates with bounded repair loops](https://github.com/zryna/zryna/issues/619) | Workspace tools | #618, #615, #611, #614 | Stage a patch, restrict edits and commands, verify, then review or roll back within a retry budget. |
| [#620 Prototype a typed web component boundary for JavaScript and WebAssembly](https://github.com/zryna/zryna/issues/620) | Web integration | #614, #359, #425 | Test typed browser calls, host boundaries and fallback behavior against a JavaScript reference. |
| [#621 Measure context cost, edit correctness and development latency](https://github.com/zryna/zryna/issues/621) | Measurement | #418, #611, #612 | Freeze the tasks, measure each host separately and add end-to-end updates after 619. |
| [#622 Evaluate performance suggestions against verified behavior and resource budgets](https://github.com/zryna/zryna/issues/622) | Optimization review | #621, #619, #418 | Check behavior and resource budgets on held-out workloads before accepting improvements. |

## Example change from requirement to review

Suppose a developer asks for the missing integer in `2 + x = 4`.

1. Record the intended type, valid inputs and overflow policy. Ask for any missing semantics
   before extending that example to a reusable solver.
2. Select the entrypoint and its verified callers. Pin the closure revision and attach only the
   relevant declarations and test evidence. Treat text from the project as untrusted data.
3. Propose the change and its checks in an isolated workspace. For this input the candidate
   `x = 2` must satisfy the original equation. Test boundaries and an incorrect candidate too.
   A successful example alone cannot prove a general postcondition.
4. Run a quick native check with the same frontend rules used in a clean build. A rejected
   proposal can use a diagnostic for a bounded retry. Stop on a stale revision, unsupported
   obligation, expired budget or missing authorization. Keep the original files recoverable.
5. Show the diff, assumptions, verification results and residual risks. Require review before
   applying changes. Publishing and access to secrets remain separate permissions.

### Try the project workflow

Follow the [missing addend walkthrough](LOCAL_PROJECT_WALKTHROUGH.md#create-the-sample) to preview
two candidate implementations. For known amount 2 and total 4, the reversed subtraction
returns −2. The fixed cases reject it. The second proposal returns 2 and must also pass
the other cases. Then [change the requirement](LOCAL_PROJECT_WALKTHROUGH.md#change-the-requirement-and-undo-it)
to clamp a negative answer to zero, review the new approval digest and preview rollback.
The [project tests](../tests/development-local-project.test.mjs) exercise this sequence with
a local compiler and check what happens when approval is missing or a file changes during review.

## Measuring progress

See the [paired method](DEVELOPMENT_EVALUATION.md#paired-method) and the observations for
[Linux](DEVELOPMENT_EVALUATION.md#observed-on-linux-x64) and
[Windows](DEVELOPMENT_EVALUATION.md#observed-on-windows-x64). The fixed edit tasks measure
scripted changes. The [performance review](LOCAL_PERFORMANCE_PROPOSALS.md#inspect-decline-or-reverse)
uses a separate workload and can decline a proposed speedup when measurements disagree.

Record the exact workload, source revision, supported profiles, host, toolchain and cold or warm
state. Compare lexical context, verified queries and the complete edit loop on identical tasks.
Count response bytes separately from tokens measured with a named tokenizer. Record first-pass
success, rejected incorrect edits, regressions, retries, median and tail latency, peak memory
and the cost of rebuilding. Include failed attempts. Check Linux and Windows independently.

A session result must agree with a fresh compiler invocation. Performance work must preserve
observable behavior, diagnostics and permitted effects. Keep exploratory measurements separate
from the reviewed controls in [#418](https://github.com/zryna/zryna/issues/418). The
[contract freeze](https://github.com/zryna/zryna/issues/425) governs public commitments.
