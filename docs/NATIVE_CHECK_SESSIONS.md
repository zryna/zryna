# Local native check sessions

The driver supports opt-in check-only sessions for the source-checkout `control-flow-v1`
profile. The native parser, workspace source resolver, semantic analysis and verified IR supply
the result. A successful check returns function identities and resolved direct-call edges. Source
rejection returns structured diagnostics and an absent graph. This path has no target selection,
artifact emission, project writes, build hooks or guest execution.

## Use from a checkout

Run a cold check from the root of the workspace to inspect:

```sh
cargo run --locked -p zryna-driver --example development_check -- src/main.zry
```

The example prints one JSON result to stdout. Exit status 0 means the compiler accepted the
program. Status 1 means source rejection with compiler diagnostics, and status 2 means an
invalid request, an unavailable service or an exhausted budget. The result uses
`zryna.native-check.v1` and contains `profile`, `report` (structured-diagnostics-v2), and
`graph`. The graph contains the selected entry, a canonical source graph revision, ordered
module paths, function identities with byte spans, and resolved caller/callee identity pairs.
Each function identity is a pair of zero-based module and declaration indices.

## Share one process with an editor

A trusted local editor host can launch the source-built language server with the fixed workspace:

```text
zryna-language-server --native-check-root <absolute-workspace-root>
```

The private transport is Content-Length framed JSON-RPC over inherited stdio. The launch root
must match the initialize URI. The launch uses the native compiler in the process, with no Node
or frontend subprocess. The host can route full-text editor document notifications and
`zryna/checkSaved` requests through the same initialized LSP connection. A saved-check request
takes exactly `{"entry":"src/main.zry"}` and returns the same result body as the checkout example.
It has a separate driver connection from the editor, so it observes only saved workspace files.
The editor receives `zryna/publishNativeCheck` with the full check, revision and open-document
versions, plus standard diagnostics for open files. The first admitted open file selects the
entry and other admitted open files supply overlays. A rejected open or change preserves the
last admitted editor revision and its pending diagnostics. Closing the entry selects the next
open URI in sorted order and immediately clears diagnostics for the closed document. If the
remaining documents cannot be admitted, the previous editor revision is retired. The editor
connection is also released when all documents close.

A host can use the checkout example in shared mode by passing `ENTRY --session REQUEST_ID`.
The host reserves a positive numeric JSON-RPC ID, forwards the framed stdout request into the
initialized server, and pipes its matching framed response back to the example's stdin. The
host continues routing editor traffic independently. In this mode the example writes the result
to stderr, leaving stdout for the request stream. The example uses a cold check in its working
directory on a transport failure or unavailable shared check. The host must launch both clients
for the same workspace and correlate responses before forwarding them. Independent shell
invocations use their own cold check unless a host attaches their pipes. No listener, named
socket or ambient service discovery is required.

Legacy source-built and installed LSP launch options, initialization, formatting and definition
continue to use their existing paths. The native check mode exposes no formatting or definition
capability. To roll back the editor, restart it with the existing legacy launch and profile
options. The checkout example defaults to a fresh native check. Unsupported profiles and
invalid, escaping, duplicate or cross-root inputs are rejected. Protocol messages cannot select
a workspace or tools.

## Lifetime and resource limits

- A service holds one trusted root, one worker and up to eight independent connections. Per
  connection it retains at most one queued request, one version set and one completed reply.
  Only one additional request can be physically running across the whole service. The newest
  admitted revision replaces queued work and discards the prior reply for that connection.
- Each request permits up to 32 distinct overlays and 1 MiB of UTF-8 overlay text. The native
  source resolver also enforces its existing workspace file, source-byte, directory and import
  limits. Analysis stays inside the existing parser and semantic-verifier budgets.
- Encoded results are limited to 1 MiB each, and a graph has room for 4,096 module, function
  and call records total. The workspace-wide cache contains up to four such results and
  evicts the least recently used entry first. It retains encoded diagnostics and graph results
  with exact source-graph digests, without retaining source overlays, parsed syntax or IR.
  An authenticated capture of the current source closure precedes every cache lookup, including
  warm checks. Closing a connection releases its queued work, versions, unpublished output and
  cache entries. A response already delivered belongs to the client.
- Requests expire 30 seconds after they are queued. The service observes cancellation between
  source files and compiler stages, and fences completion on the connection's live revision.
  A cancelled worker releases its one in-progress request at the next checkpoint. A single
  filesystem operation or compiler phase can finish before that checkpoint. The caller's
  synchronous wait spends only the time remaining since enqueue. Shutdown sends any pending
  saved check's cancellation response before acknowledging shutdown and releases retained
  state. The service joins its worker on teardown. The language server checks the current
  revision when it flushes editor notifications.

Run focused tests with `cargo test --locked -p zryna-driver --lib native_checks`,
`cargo test --locked -p zryna-driver --example development_check`, and
`cargo test --locked -p zryna-language-server --test process native_check`. Legacy process
coverage also needs the repository's pinned frontend host.
