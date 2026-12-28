# Semantic queries for ownership and bounded generics

Run `semantic_context` from the selected trusted checkout root. Cargo builds only the host
example. The query captures and verifies the selected source closure in memory. The checkout
query has no installed CLI command, backend selection, guest execution, or artifact output.

| Selection | Response format | Verified facts |
| --- | --- | --- |
| Omit `--profile` or use `--profile control-flow-v1` | `zryna.semantic-context.v1` | The existing [control-flow record](DEVELOPMENT_CONTEXT.md#query-verified-calls). Both selections return identical bytes. |
| `--profile data-ownership-v1` | `zryna.semantic-context.ownership.v1` | V4 definitions, signatures, direct calls, reverse callers, places, transfers and loan records. |
| `--profile bounded-generics-v1` | `zryna.semantic-context.generics.v1` | V5 original definitions, closed type arguments, realized function instances and resolved calls between instances. |

Other profile names are rejected. Each profile verifies the whole selected import closure
before projecting facts. The v5 query runs the native parser in process with the existing
source and verification budgets. Discovery checks the deadline before and after analysis.
It cannot interrupt an in-process parse. The response byte limit applies to the resulting record.
Source errors reject the query and retain the owning diagnostic code when available.
A failed borrow or specialization yields no graph. These formats are separate from
compiler bundle manifests.

## Ownership transfer

From the checkout, stage the same original files as the M3 owned-aggregate conformance case.
Use a fresh directory under the checkout's ignored cache.

```sh
mkdir -p .zryna/cache
sample=$(mktemp -d .zryna/cache/semantic-ownership.XXXXXXXX)
cp tests/m3-fixtures/conformance/owned-aggregate.zry "$sample/main.zry"
cp tests/m3-fixtures/conformance/owned-aggregate-body.zry "$sample/math.zry"
cargo run --quiet --locked -p zryna-driver --example semantic_context -- "$sample/main.zry" \
  --profile data-ownership-v1 --focus "$sample/math.zry::aggregate" --max-bytes 65536
```

`score` calls the `aggregate` declaration in `math.zry`. In that function, the move from
`copied` appears as `move-from-place`. Its function-local `result` value is an operand of the
`initialize-place` that receives it. Resolve a place ID against the same function's `places`
records. A place has an authenticated byte range, a verified type and a root or projection
kind. Compiler-created places can share the source range of the operation that created them.
Borrow records report the compiler's loan ID and, on creation, its shared or exclusive access.

Function IDs are `[module index, function declaration index]`. Nominal type references use
the same pair shape in the separate `dataDefinitions` list. Place, value, block and loan IDs
belong to one function. Ownership records describe selected verified operations. They do not
provide a runtime trace, complete liveness at an arbitrary source position, or cleanup traces.

## Bounded generic calls

```sh
cargo run --quiet --locked -p zryna-driver --example semantic_context -- \
  crates/zryna-driver/examples/semantic_context/fixtures/generic/main.zry --profile bounded-generics-v1 --max-bytes 65536
cargo run --quiet --locked -p zryna-driver --example semantic_context -- \
  crates/zryna-driver/examples/semantic_context/fixtures/generic/main.zry --profile bounded-generics-v1 \
  --focus crates/zryna-driver/examples/semantic_context/fixtures/generic/values.zry::identity
```

In this fixture, the imported alias `relay` resolves to the `identity` declaration in
`values.zry`. Its `i32` and `bool` instances are distinct and both refer to that declaration.
A realized instance records its original function ID, ordered closed type arguments, verified private signature and
inbound and outbound instance IDs. Compound type descriptions include their root kind and the SHA-256 of the complete
canonical type key. Nominal types can reference their original row in `dataDefinitions`.
`entryExport` comes from the scalar ABI and is distinct from source-module `sourceExport`.
A template can appear in `definitions` without any realized instance. The query does not
infer missing specializations or report per-call source spans, generic ownership flow, emitted
code, or runtime calls.

## Selecting and reusing a graph

Use the exact declaration name in `--focus <module.zry>::<name>`. An imported alias is
a call spelling and a focus resolves the original declaration. Focus keeps the selected
function and the endpoints of its direct call edges. For generics it keeps edges incident
to any realized instance of the selected definition. Neighbors can have other edges
outside the response. Module and data declaration inventories still describe the admitted
closure.

A response `revision` identifies the complete profile-specific source closure, including
imports outside the focus. Pass it as `--revision <64 lowercase hex digits>` to reject a
changed closure. IDs and byte ranges are valid for that profile and revision. The
`--max-bytes` range is 256 to 65536 bytes including the newline, with a default of 4096.
A stale, invalid or oversized query exits 2 and emits no graph.
