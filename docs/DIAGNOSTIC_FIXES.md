# Review a correction against an editor revision

The checkout client in [diagnostic-fix.mjs](../scripts/dev/diagnostic-fix.mjs) accepts an
editor's complete approved set of in-memory buffers. Start with a trusted checkout and
the [native checker](NATIVE_CHECK_SESSIONS.md). The client supports control-flow-v1
and structured diagnostics v2. It leaves the installed command and protocol unchanged.

## A subtraction copied from a math document

Build `cargo build --locked -p zryna-driver --example development_check` and select its
absolute executable path in the trusted host. On Windows the filename ends in `.exe`.
For an initial preview, run the following in a module at the repository root.

```js
import { CorrectionSession } from './scripts/dev/diagnostic-fix.mjs';

const editor = new CorrectionSession({
  binary: process.env.ZRYNA_NATIVE_CHECK,
  entry: 'main.zry',
  documents: [{
    path: 'main.zry',
    text: 'export function part(a: i32, total: i32): i32 { return total − a; }\r\n',
  }],
});
const suggestion = await editor.preview();
if (suggestion) console.log(suggestion.edits, suggestion.reason, suggestion.alternatives);
```

The mathematical minus `−` at U+2212 produces one `ZRYNA-F1501` diagnostic. The replacement
is ASCII `-`. The reviewed expression becomes `return total - a;`. The preview is available
only when the original entry reports this exact character at a single source location
and the changed buffers pass a clean check with an accepted graph and no diagnostics.
Other invalid characters, errors in dependencies and multiple errors have no applicable fix.
Leave the source unchanged for manual review when `preview()` returns `null`.

## Approval and publication

Display the whole change first. After independent user confirmation, pass the digest the
host recorded at review time as `approve` to `await editor.apply(suggestion, { approve })`.
The digest identifies a choice. It cannot establish consent on its own. Never have a
proposal supply the approval decision. Applying rechecks both versions with the selected
checker and compares the entire record before swapping the in-memory revision. The client
does not save files, run a project, change tests or interpret suggestion text as a command.
The editor owns any subsequent save and must check the document version before that write.

Call `editor.replace(documents)` with the entire set on every edit, undo, rename, dependency
change or close. Each update invalidates pending previews and approvals before the client
validates the buffers. If the update omits the entry or exceeds the limits, `replace` reports
the invalid input, `editor.current` becomes `null`, and `preview()` returns `null` until a
valid update arrives. Restoring identical bytes creates a new revision and requires a fresh
approval. A changed checker, repeated application, redirected edit or additional edit also
invalidates the operation. Pass an `AbortSignal` as `signal` to either async method to cancel.

## Record and limits

The [closed record schema](../spec/diagnostics/diagnostic-fix-v1.schema.json) describes
one replacement. Reject unknown versions. Spans are zero-based UTF-8 byte offsets with an
exclusive end, including CRLF bytes. The source digest covers the original entry bytes.
The revision covers the editor session, entry, version and sorted exact document contents.
Opening a separate session invalidates earlier approvals even for identical buffers. The checker
digest and accepted graph revision bind the recheck. Schema validation alone cannot
establish source identity or applicability.

Supply 1–32 flat, portable ASCII `.zry` filenames and up to 1 MiB of well-formed UTF-8
in total. Use a trusted, private temporary directory. Each cold check runs for up to 30
seconds in a newly created copy containing only the supplied files. A reply observed
after the deadline is discarded. The checker has a bounded response and uses no shell.
The client gives the direct process up to five more seconds to close and retains the
copy if it cannot confirm closure. It removes the copy after confirmed closure.
The host must select the executable independently of workspace text. Checks are local.
