# Preview a task from a verified declaration

Run `scripts/dev/task.mjs` in a trusted checkout with the pinned runtime. It builds a
local review packet for one `control-flow-v1` function. It uses the [semantic
query](SEMANTIC_QUERIES.md) with an explicit trusted host executable, checks the
source snapshot and reads a bounded requirements record from standard input.
It does not build or run the user's program, edit files or contact a service.

## Find the missing addend

Suppose `known + missing = total` and both inputs are signed `i32` values. For
`known = 2` and `total = 4` the missing value is `2`. The request below uses an
existing two-argument function as the location for a **proposed** change. Its
current behavior is addition. Nothing in the preview claims it already subtracts.

From the checkout root in Bash, build the host query once. Inspect the first result
and copy its `sourceRevision` into `snapshot`. A query's page revision and the source
revision are different values.

```sh
cargo build --locked -p zryna-driver --example semantic_context
binary="$PWD/target/debug/examples/semantic_context"
entry=tests/m4-fixtures/scalar-core/main.zry
symbol="$entry::add_i32"
node scripts/dev.mjs semantic "$entry" --symbol "$symbol" --binary "$binary"
snapshot=8278f77d029db6a7e76445a629899c3f26dc23a989c2d9f64bf68e6b4b849de1
request='{"format":"zryna.task-request.v1","goal":"find the missing addend","allowedFiles":["tests/m4-fixtures/scalar-core/main.zry"]}'
printf '%s\n' "$request" | node scripts/dev/task.mjs "$entry" --symbol "$symbol" --binary "$binary" --revision "$snapshot"
```

The example snapshot is valid only for the original fixture bytes. Review a changed
revision before using it. On PowerShell use the absolute path of `semantic_context.exe`,
the same compact JSON input and UTF-8 output encoding when piping text.

The result contains a proposed prompt and a structured record. Add `--text` for the
human-readable prompt alone. A complete prompt names the requested file and signature,
lists examples and requests verification. Under the [existing subtraction rules](../spec/language/CONTROL_FLOW_MODULES_V1.md)
the inputs `[5, 2]` produce `-3`. The boundary `[1, -2147483648]` wraps to `2147483647`.
A conflicting expected result leaves an open question. This preview makes no assumptions
about proposed language contracts.

## Request fields

Use one UTF-8 JSON object up to 8,192 bytes including an optional LF or CRLF. Serialize it
in compact `JSON.stringify` form. Duplicate keys, alternative escapes, extra whitespace
and unknown fields are rejected. Only `format` is mandatory for an unresolved preview.

| Field | Meaning |
| --- | --- |
| `format` | `zryna.task-request.v1` |
| `goal` | `missing-addend`, `find the missing addend`, `लुप्त योगपद ज्ञात करें` or `অনুপস্থিত যোগপদ খুঁজুন` for the arithmetic task. Use `verify-examples`, `verify the examples` or `उदाहरण जाँचें` for supplied expectations. Unrecognized text becomes an open question. |
| `allowedFiles` | Zero or one portable relative `.zry` path matching the explicitly selected declaration. An empty scope needs clarification. This field grants no write permission. |
| `examples` | Up to 12 objects with `args` and `expected`. Values must be booleans or signed 32-bit integers. Negative zero is rejected. Up to 16 arguments are checked against the actual parameter order. |

A goal may occupy up to 512 UTF-8 bytes. An allowed file must match the file in
`--symbol` before the semantic query starts.

For example, `{"args":[2,4],"expected":2}` is one expectation. Contradictory examples,
incompatible signatures and missing requirements produce `unresolved`. Resolve every
question before acting on the task. The tool never interprets arbitrary natural language
as authorization.

## Output and privacy

- `zryna.task-preview.v1` records the canonical goal, assumptions, examples, questions,
  acceptance steps and checks. The declaration includes verified file and declaration
  digests, the signature and direct edge counts. The source revision identifies the whole
  import closure, and the compiler digest identifies the selected executable.
- `review` describes an inspectable proposal. `execution` stays `not-observed`.
  `digest` covers the canonical task and rendered prompt. It is a change detector.
- `--tokens` accepts 256 to 8192 and defaults to 1024. `estimatedTokens` uses the
  complete compact record size including LF divided by three, rounded up. `promptBytes`
  measures just the prompt string. `over-budget` returns the required estimate without
  fragmenting examples or permissions. Text mode rejects an incomplete packet.
- Invalid, stale or unavailable source selections exit 2 with no packet. Source comments,
  raw request text, unrelated paths, source bodies and binary paths are not copied to
  the prompt. Use non-sensitive paths and symbols. Common credential-like names are
  rejected, but supplied scalar values and selected identifiers can themselves be private.
  Review before sharing. There is no telemetry or background transmission.
