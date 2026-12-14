# Replaceable frontend providers

Current source checkouts select the compiler-owned native lexer/parser by default. Native
compilation requires neither Node.js nor pnpm. The driver retains the running compiler image
and invokes its fixed syntax worker through the same bounded `WorkerFrontend` transport and
version-specific syntax verifier used by the bootstrap provider. Neither provider owns language
semantics, module resolution, IR, layout, ownership rules, or backend selection.

`--provider native` selects this default explicitly. `--provider bootstrap` selects the pinned
TypeScript 6 adapter and requires the direct Node.js 22.22.1 executable plus locked adapter
dependencies. `--provider compare` runs both providers over the same authoritative source map
and requires exact equality of their independently verified snapshots before semantic dispatch.
A provider failure or disagreement stops compilation; it never selects a fallback. Install the
compatibility dependencies with pnpm 11.18.0 and `pnpm install --frozen-lockfile` when using those
explicit modes or running the contributor conformance suites.

JavaScript and core WebAssembly **execution** still require a separately selected Node.js target
host. Native linking and execution retain their documented SDK and platform requirements. These
runtime requirements do not make Node a native frontend dependency. Source-checkout command and
server profiles also select native syntax by default; their Wasmtime execution, private guest
requests, listener approvals, finite budgets, and create-only records retain their existing rules.
See [the CLI](CLI.md#compiler-provider-selection), [command execution](WASI_COMMAND_GETTING_STARTED.md),
and [bounded server profiles](WASI_SERVER_STATUS_V1.md).

Native v2 source-candidate installations contain no bootstrap or Node payload and reject
bootstrap/compare selection. Existing immutable v1 installations retain their original provider
and runtime contracts. See [migration and qualification evidence](NATIVE_PROVIDER_MIGRATION.md).

## TypeScript 6 compatibility

The bootstrap adapter uses the public TypeScript 6 API for parsing, source locations, and basic
declarations. It remains an explicit compatibility and differential-conformance provider. It
performs no module resolution and is selected for available API access, not runtime speed.

The adapter wrapper and its actual compiler implementation are locked, and the worker reports the
runtime compiler version in its exact protocol-v2 handshake. It may return only ZRYNA-owned
normalized data. Zryna semantics remain authoritative.

## TypeScript 7 readiness

[TypeScript 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)
ships a native compiler. The [7.0.2 package](https://registry.npmjs.org/typescript/7.0.2)
exposes its scanner and syntax interfaces under `typescript/unstable/`.
The [7.1 release candidate](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1-rc/)
introduces new API paths. Neither release replaces the pinned bootstrap provider in this checkout.

Before adopting another provider, verify the supported API on a stable release and
compare token boundaries, syntax trees, rejection categories and UTF-8 source spans
across the profile fixtures. Measure end-to-end Zryna builds separately from upstream
command-line timings. The default frontend already runs inside the native toolchain.

Provider selection is capability-based:

```text
handshake
├── provider identity and exact version
├── Zryna protocol version
├── module-resolution capability
└── semantic-diagnostics capability
```

A provider version mismatch, crash, malformed message, incomplete project file set, or reported
unsupported syntax fails closed. Completeness inside each source file remains a parser
conformance property: the provider-neutral DTO verifier does not independently reconstruct every
source subtree. Native/bootstrap differential qualification exercises that boundary without
weakening either syntax verifier.

## Reading a module rejection

For `control-flow-v1`, `data-ownership-v1` and `bounded-generics-v1`, read the
message and guidance alongside `ZRYNA-F1103`. A rejected request and a malformed
protocol response share this code.

For a rejected request, first check the selected profile's syntax. Use named
imports such as `import { step } from "./math.zry";` when importing a function.
A bare import such as `import "./math.zry";` is unsupported. The same rejection
can also occur in a function body. For example,
`return (input + 1);` uses a grouping expression. A typed local names the
intermediate value in all three profiles.

```ts
export function value(input: i32): i32 {
  const result: i32 = input + 1;
  return result;
}
```

If the input is supported, check which frontend was selected. A native build can
reject syntax on a machine without Node.js. For an invalid protocol response,
check the provider installation and protocol version. A global diagnostic has
no verified source location. Keep its code and message together when reporting it.

## Source-coordinate contract

Protocol v2 `span.start` and `span.end` are zero-based, half-open UTF-8 byte offsets. The
TypeScript adapter therefore converts its native ECMAScript UTF-16 code-unit positions before
emitting a snapshot. It rejects ill-formed strings and never rounds an offset that splits a
surrogate pair. Non-ASCII adapter fixtures are required on Linux and Windows.

The compiler constructs the authoritative bounded `SourceMap`. Protocol-v2 responses deserialize
into `RawProjectSyntaxSnapshot`, whose IDs, paths, collection bounds, diagnostics, and
`UntrustedSpan` values have no compiler authority. `verify_snapshot` requires the exact complete
file set, canonical identifier/path pairs, bounded declarations and text, and source-map-valid
UTF-8 ranges before constructing `ProjectSyntaxSnapshot`. Provider transport bytes are bounded
before JSON decoding. Protocol v2 extends the original declaration boundary with executable
syntax without changing the meaning of `start` and `end`. Its raw DTOs and verified types
live in `zryna-syntax`, below all provider implementations. See
[Syntax protocol v2](SYNTAX_PROTOCOL_V2.md).

## Protocol migration state

| Capability | Protocol v1 | Protocol v2 |
| --- | --- | --- |
| Declaration signatures | retained as a legacy core contract | implemented |
| Executable function bodies | unavailable | contract and verifier implemented |
| TypeScript 6 emission | legacy declaration path | implemented and fail closed |
| Semantic lowering | unavailable | implemented for the first strict one-file subset |
| Native Zryna provider | unavailable | current default; separate v3/v4 modes preserve their exact protocols |

Selecting v2 requires an exact v2 handshake. No compiler path silently upgrades a v1 response.
Provider error diagnostics stop compilation before semantic lowering. Provider warnings remain
observable on successful source-to-verified-IR results. The pinned TypeScript 6 suite proves that
its recognized unsupported constructs produce such an error and that expression
rollback leaves no smaller accepted arena. A structurally valid provider that silently omits an
arbitrary source subtree is outside what the DTO verifier alone can prove. Both parsers remain
subject to their frozen conformance and differential qualification gates; native selection does
not turn a raw DTO into compiler authority.

## Worker discovery and lifecycle

The host resolves the worker executable, argument list, and working directory before constructing
`WorkerSpec`; executable and directory paths must be absolute. `WorkerFrontend` passes every
argument directly to `Command` and never invokes a shell or parses a command-line string. Windows
batch wrappers are rejected. The inherited environment is cleared before launch; on Windows only
`SystemRoot` and `WINDIR` are copied when present so the operating system can start the executable.
No caller `PATH`, Node preload/search setting, credential, proxy, or adapter test override reaches
the provider implicitly.

The worker is the leader of a fresh Unix process group or the root of a Windows Job Object. The
configured executable is trusted to leave its descendants in that containment boundary. The
post-spawn session reserves part of its single deadline for explicit cleanup and drains all three
pipes on every return path. Unix cleanup signals the group and polls until it is empty. Windows
cleanup uses suspended creation with Job assignment before resume, requires a successful Job-wide
termination request, then confirms leader exit and pipe/task completion. `ZRYNA-F1108` reports any
cleanup-protocol failure. The non-blocking drop guard is only an emergency fallback; it never
performs an unbounded wait.

Each analysis uses one fresh child process and one authenticated NDJSON session:

1. send request id 1 for `handshake`;
2. require the configured provider id, exact runtime version, protocol, and complete capabilities;
3. only after that succeeds, send request id 2 with the authoritative source set;
4. require exactly one correlated analysis response, clean EOF, and successful process exit;
5. decode and verify the snapshot against the same `SourceMap` before returning it to the driver.

After the operating system returns a successful spawn, a single monotonic 30-second maximum
deadline covers the authenticated session and its cleanup. Synchronous operating-system spawn time
is outside that timer; a spawn error fails as `ZRYNA-F1101`. The handshake frame is limited to
64 KiB, an analysis response to 16 MiB, aggregate stdout to their combined fixed bound, stderr to
64 KiB, and each serialized request to 72 MiB. Callers may tighten these budgets but cannot expand
them. Timeout, overflow, malformed or extra frames, wrong ids, provider rejection, pipe failure,
and unsuccessful exit all fail closed with stable `ZRYNA-F11xx` categories. Every post-spawn
failure closes stdin, requests containment-wide termination, and confirms the platform-specific
bounded cleanup protocol before returning.

## Migration to a native Zryna frontend

The permanent provider-neutral path is:

```text
native Zryna lexer → parser → versioned raw syntax snapshot → matching Zryna verifier
```

Protocol v2 is the implemented M1 instance of this path. Protocol v3 now has a separate exact
schema, pinned TypeScript 6 syntax-only worker, opaque source-map-bound verifier, and typed worker
transport. The driver selects it only for exact `--profile control-flow-v1`; omission preserves the
protocol-v2 M1 compiler and CLI path.
Because all later phases depend on ZRYNA-owned verified syntax and IR, replacing the bootstrap
provider must not modify semantic behavior or any backend.

The native implementation uses `zryna_frontend::native_lexer` and its bounded v2/v3/v4 parsers.
Lexing consumes an authoritative `SourceMap`; raw admission through `admit_and_lex` first checks
canonical paths, byte limits and strict UTF-8. Invalid or truncated encoding receives an exact
pre-authority `RawByteSpan`, rather than a forged source-map `Span`. Source-ordered tokens and
trivia retain opaque UTF-8 spans, with the frozen 8 MiB aggregate source ceiling and fixed token,
trivia and diagnostic limits.

The compiler-owned worker receives only bounded source text over stdin and emits untrusted
candidate DTOs. It performs no filesystem discovery or import resolution. Fatal lexical/parser
failures are protocol rejections carrying their owning diagnostic identity; recoverable syntax
diagnostics remain in the original candidate result. The matching existing syntax verifier must
admit the complete candidate before any semantic or backend work. Lexer witness checks preserve
the bootstrap scanner's `ZRYNA-F2002` and native lexer's `ZRYNA-F1501` identities rather than
renaming one owner's diagnostics to match another's.

Source image identity, worker process containment, response/source limits and publication
checkpoints remain enforced for native selection. Compare mode charges both physical analyses
against the module-discovery call, cumulative source-byte and timeout budgets.
The frozen public source and graph registries define the required syntax, diagnostic, verified-IR,
artifact, runtime and installation qualification. Implementation availability is separate from a
passing qualification receipt; consult [migration and evidence](NATIVE_PROVIDER_MIGRATION.md) for
what each acceptance lane proves.

## Protocol v3 and internal module discovery

M2 protocol v3 adds source-faithful DTOs for named imports, locals, assignment, direct calls,
exact operators, blocks, `if`, and `while`. It is a new exact protocol; protocol v2 is not modified
or implicitly upgraded. The TypeScript 6 provider will continue to advertise
`module_resolution: false`: it reports import specifiers and spans but never reads a dependency,
chooses a resolved path, or supplies a compiler symbol identity.

The driver implements an isolated protocol-v3 module-discovery boundary. Starting from one
validated entrypoint, it analyzes only each newly discovered bounded batch, resolves verified
explicit relative `.zry` imports, and safely reads unresolved files through retained no-follow
workspace capabilities. After closure it builds the immutable source map once and requests one
final complete snapshot; only that final-map-bound snapshot can be returned by the closure API.
Exact path, graph, fixed-point, race, cycle, identity, and resource rules are documented in
[M2 deterministic module closure](M2_MODULE_CLOSURE.md) and specified normatively in
[scalar control flow and modules v1](../spec/language/CONTROL_FLOW_MODULES_V1.md). The public driver
and CLI select protocol v3 only under explicit `--profile control-flow-v1`; omission preserves the
protocol-v2 M1 path. The final authenticated closure can enter the
[M2 straight-line semantic boundary](M2_STRAIGHT_LINE_SEMANTICS.md) and
[control-flow extension](M2_CONTROL_FLOW_SEMANTICS.md), then the sealed internal
[M2 JavaScript backend](M2_JAVASCRIPT_BACKEND.md) or
[M2 core WebAssembly backend](M2_WEBASSEMBLY_BACKEND.md), or the independently resealed
[M2 native MIR profile](M2_NATIVE_MIR.md) and its audited internal
[Linux x86-64 native backend](M2_NATIVE_BACKEND.md). Those sealed boundaries are surfaced only
through the explicit profile and its manifest-v2 atomic transaction.

## Protocol v4 data and ownership syntax

Protocol v4 is a separate M3 contract. It adds a module-flat, canonical type-syntax
arena; nominal struct and enum declaration syntax; fixed arrays and compiler-known owned,
borrowed, shared, and weak container spellings; and source-faithful construction, projection,
match, and weak-upgrade forms. The pinned TypeScript 6 worker uses parser AST shape and exact UTF-8
byte spans only. It does not create a TypeScript `Program`, resolve a symbol or module, infer a
type, classify a move, compute layout, apply ownership rules, or construct IR.

The matching Rust transport requires exact protocol version `4` and the capability tuple
`module_resolution: false`, `semantic_diagnostics: false`, `control_flow_v1: true`, and
`data_ownership_syntax_v1: true`. Its bounded decoder and source-map verifier reject the complete
response on unknown fields, malformed or non-source-faithful spans, noncanonical arenas,
prototype-sensitive names, or the first item beyond a frozen limit. Protocols v2 and v3 remain
independent and unchanged. The public data-ownership profile and command profile select v4
explicitly; their semantic phases consume only its opaque verified snapshot. See
[syntax protocol v4](SYNTAX_PROTOCOL_V4.md).
