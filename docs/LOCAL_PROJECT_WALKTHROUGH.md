# Review a small project before and after a requirement changes

The [sample workspace](../scripts/dev/local-project.mjs) is a checkout-only editor client.
It returns a complete in-memory application with source, examples and a guide. Each
proposal runs in an isolated temporary checkout. Original user files stay untouched.
The client has no installer, deployment, network or Git publication step.

## Prepare the host

Use a trusted local checkout with tool locations that other users and project code cannot modify, the pinned tools and the local setup from the repository
README. Build the scalar CLI and both checker examples from the same reviewed source.

```sh
cargo build --locked -p zryna
cargo build --locked -p zryna-driver --example semantic_context --example development_check
```

Select their absolute executable paths in the host. The examples below use
`ZRYNA_SAMPLE_COMPILER`, `ZRYNA_SEMANTIC_EXAMPLE` and `ZRYNA_NATIVE_CHECK`. Add the `.exe` suffix on Windows.
Use a private temporary directory. The target for this example is JavaScript on both hosts.
It uses the [task preview](TASK_PREVIEWS.md) to verify the selected declaration before
building. A preview, a compiler check and execution require separate decisions.

## Create the sample

The application computes a missing addend given the known amount and a total.
If the known amount is two and the total is four, the missing amount is two.
The first candidate reverses the operands. A correct implementation also handles
negative answers and wrapping subtraction.

```js
import { SampleWorkspace } from './scripts/dev/local-project.mjs';
import { changes } from './scripts/dev/project-sample.mjs';

const app = new SampleWorkspace({
  compiler: process.env.ZRYNA_SAMPLE_COMPILER,
  semantic: process.env.ZRYNA_SEMANTIC_EXAMPLE,
  checker: process.env.ZRYNA_NATIVE_CHECK,
});
const source = text => ({ path: 'main.zry', text });
const creation = app.plan('subtract', [source(changes.reverse), source(changes.subtract)], { check: true });
console.log(creation.task.prompt, creation.alternatives, creation.approval);
```

Review both alternatives and the fixed test cases. Ask the user about checking, execution
and applying the specified plan. Only the trusted host can grant those permissions.
After approval invoke `await app.apply(creation, { approve, check: true, execute: true })`.
Use the exact digest recorded at review time for `approve`. Never derive permission from
the incoming proposal or automatically accept a digest. A plan may use up to three
predeclared source alternatives. The default attempt limit is two. Approval applies to
the current workspace instance and revision.

The client verifies a clean build and typed calls for each allowed candidate.
Inspect the result's `status`, `history`, `before` and `after` revisions, elapsed milliseconds,
estimated context tokens and source byte counts. On acceptance `app.current.files` contains
`main.zry`, `examples.json` and `README.md`. The latter two are derived from trusted cases.
There is no permission for an incoming proposal to edit them.

## Change the requirement and undo it

Return zero if the total is smaller than the known amount. Otherwise retain signed
wrapping subtraction. Review the new examples, including the change from `-3` to `0`
for inputs `5` and `2`.

```js
const update = app.plan('positive', [source(changes.positive)], { check: true });
console.log(update.task.examples, update.alternatives);
```

Obtain a new decision for this exact update. Apply it as above, then inspect the new
version. Replanning an already accepted output returns `already-applied` when invoked
with the appropriate approvals. This is a no-op without a new build receipt.

Preview the undo before requesting approval.

```js
const undo = app.previewRollback();
console.log(undo.revision, undo.restoreRevision, undo.files, undo.approval);
```

Show which files and contents would be restored. After a new user decision, call
`app.rollback(undo, { approve: approvedRollbackDigest })` with the digest the host
recorded for that undo. The previous files return together as a new revision. A pending
undo expires when the revision changes or the workspace closes. Rollback is one step.

## Failure and ownership

Forward every editor change using `app.edit(path, text)`. A manual edit invalidates
rollback and pending plans and protects the new text. Keep a copy of the editor state
before leaving the process. The host owns any export, version check and disk write.
Cancel via an `AbortSignal` passed as `signal` to `apply`. Cancellation stops new work.
The 240-second approval budget covers plan revalidation, attempts and the final identity
check before publishing a new revision. An admitted compiler or checkout command can drain
within its 60-second limit. A result
observed after that deadline is rejected even if the child exits successfully. The executor
allows up to five more seconds for the direct child to close, then requests termination if
that child is still running. If a timeout or output limit leaves process cleanup uncertain,
the report sets `failure.scratchRetained` and the executor leaves the private scratch directory
in temporary storage. Rejected, interrupted and
exhausted operations preserve the approved files.

An unavailable or interrupted operation reports a fixed `failure.phase` and `failure.reason`.
A checkout failure points to local Git and checkout setup, a build or run failure points
to the selected compiler or its output, and a cleanup failure points to temporary storage.
Reports omit raw child output and host paths. After a conflict, preserve
the user edits and start a separate reviewed workspace. After a failed attempt inspect
the returned evidence before choosing another candidate. A successful exercise is
development evidence only.

For the offline replay set all three executable paths, then run
`node --test tests/development-local-project.test.mjs`. The tests cover a wrong but
compilable proposal, a malformed minus sign, rollback, a conflicting edit, malformed path requests, permission
denial, alteration of generated tests, cancellation, late results and excess command output.

For a rejected mathematical minus sign, the build reports `ZRYNA-F1103`. The
[native fix preview](DIAGNOSTIC_FIXES.md) separately locates `ZRYNA-F1501` in the
same proposed text. Advice is recorded for inspection. A later attempt can only use
one of the original approved alternatives and must pass the full sample verification.

The development tooling workflow runs the task, correction and local project
tests serially on each supported host, using the same freshly built examples
and compiler as the saved-edit replay. Inspect both host results. The tests
operate only on disposable workspaces and do not approve a real project edit.
