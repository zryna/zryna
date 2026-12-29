# Bounded arithmetic obligation checker

The [bounded evaluator](../crates/zryna-ir/src/control_flow_v1/bounded_contracts/mod.rs) implements
finite-domain evidence for [#617](https://github.com/zryna/zryna/issues/617) using the
[proposed checked contract model](../spec/language/CHECKED_CONTRACTS_PROPOSAL_V1.md).
An internal, opt-in path now checks one explicit postcondition on a verified M2 return.
It preserves existing source syntax, profile selection, CLI behavior and runtime guards.

## Check a return before emission

Consider this ordinary source file.

```text
export function answer(): i32 { return 2 + 2; }
```

The [driver](../crates/zryna-driver/src/module_closure/lowering.rs) accepts a declaration
span from the same immutable module closure, an explicit postcondition and work limits.
For this example, `CheckedI32AddEquals { addend: 2, expected: 6 }` succeeds.
Changing the expected sum to 5 yields a counterexample. A span taken from an independent
copy of the same file fails the identity check.

[Semantic analysis](../crates/zryna-semantics/src/control_flow_v1/bounded_contracts.rs)
lowers the authenticated program and creates the return claim.
The [IR verifier](../crates/zryna-ir/src/control_flow_v1/bounded_contracts/return_v1.rs)
reconstructs the result from the actual return instruction and its operands, checks
the entry file, export, declaration, parameters and checkpoint, accounts for every
instruction in the block and independently repeats the
finite analysis. Only a complete match yields a sealed program. The driver can then
emit JavaScript, core WebAssembly or a Linux x86-64 object from that same program.
Other functions acquire no proof. Ordinary compilation does not invoke this path.

The declaration can have up to eight Boolean parameters. Every Boolean combination
must be covered. The return is a scalar literal, an input, or one equality,
inequality, addition, subtraction or multiplication over such atoms. Predicates
compare the result with a Boolean or integer constant, optionally adding a checked
integer constant to an integer result first. Body arithmetic keeps ordinary wrapping
semantics. Unsupported input types, branches, calls and larger expressions cannot
use this path.

## Inspect a bounded integer example

The internal semantic function `check_slice` uses the same source and IR checks
for an explicitly limited domain. It returns counts or a failure. Passing a slice
to the verifier for a whole-function seal always fails.

For `take(balance: i32, amount: i32)`, select
`IntegerSlice::Nonnegative { maximum: 10 }`. Of 121 pairs from zero through ten,
66 satisfy `amount <= balance`. The return `balance - amount` is nonnegative for
all 66. The reversed expression first fails at `(1, 0)`, returning `-1`.
This predicate alone cannot establish that every nonnegative answer is correct.

For a single input `i`, select `IntegerSlice::Index { first: -1, last: 1, length: 3 }`.
The expression `i + 1` yields valid indices 0, 1 and 2. Including input 2 gives a
counterexample at the exclusive upper bound. The check reads no array and cannot
remove a bounds check.

Rows and steps apply separately to the source analysis, the independent IR check
and any witness replay. They share an absolute deadline. Ordinary compilation
keeps its existing resource limits.

## Check and replay

A `Plan` supplies positional, inclusive scalar ranges, up to four entry predicates in declaration
order, an optional scalar result projection, and one Boolean claim. The range's nominal unit is
supplied by the semantic caller. Expressions use exact signed `i32` and Boolean values. A claim
without a result projection describes the supplied snapshot, such as the scalar state at a
candidate loop header. Inductive invariants and function execution require additional evidence.

The checker validates every node, including a short-circuited branch. It enumerates the
Cartesian product in signed numeric or Boolean order, changing the last position first. An entry
predicate that returns false or fails checked arithmetic excludes that tuple before any later
predicate or projection. That matches where the candidate body can run. To investigate failures
of a precondition itself, put that expression in the claim position and include only the
preceding preconditions as filters. A separate `replay` recomputes a supplied witness tuple
and requires the exact same failure class and first expression occurrence. An occurrence's
root and operand path let the semantic caller resolve its source location via the authoritative
SourceMap for that revision. This library does not authorize diagnostics or fixes under
[#615](https://github.com/zryna/zryna/issues/615).

The optional result projection covers the supported expression-only portion of the existing
`control-flow-v1` rules. Its integer add, subtract, multiply and negate wrap. Contract arithmetic
checks exact `i32` bounds. Division detects zero before evaluating a signed quotient truncated
toward zero, and `i32::MIN / -1` overflows. Eager operation operands evaluate left-to-right.
Boolean operators short-circuit. `inBounds` tests `0 <= index < length` without reading memory.
Any later decision about an actual array index requires the separately verified array layout,
index identity, and checkpoint.

| Result | Meaning |
| --- | --- |
| `Proven` | Every admitted tuple in this exact finite plan passed. The borrowed evidence carries the plan and complete counts. A caller must separately establish that the ranges and projection cover the claimed program states before using the evidence in IR. |
| `Counterexample` | The first enumerated admitted failure, with positional scalar values, failure kind, and operand occurrence for replay. |
| `Unknown` | A row, step or time limit interrupted the check, or no tuple met the entry conditions. Even a fully enumerated empty slice cannot establish a whole program's entry domain. |
| `Rejected` | The description exceeds structural limits or uses an invalid range, expression, type, unit, or reference. |

Static proof covers the exact stated domain. A runtime guard checks an actual execution state and
may fail at that checkpoint. An unresolved check supplies neither kind of evidence. Guard insertion or
removal and any new language syntax require separate activation review.

## Limits

Each plan has at most eight input bindings and four entry expressions. Each expression has at
most 64 visited structural occurrences and depth 16, including skipped branches. The evaluator
keeps one bounded tuple and a bounded expression call stack. It does not allocate the range
product or run guest source, host calls, or a general solver. Validated paths are independent
of repository or filesystem layout.

The inclusive defaults are 4,096 candidate tuples and 262,144 steps. A caller can lower either
limit. Each considered tuple and each evaluated node costs one step. A reached `inBounds` length
literal also costs one. Limits apply to excluded tuples, so an invalid domain cannot disguise
work. Expiry of a caller-supplied monotonic deadline yields explicit `Unknown(Timeout)` and
never upgrades an incomplete check. Omit that deadline for deterministic replay. Structural
validation has its own fixed work bound before runtime budget evaluation.

## Verification

The Rust tests compare bounded withdrawal coverage with an independent enumeration, compare
arithmetic against widened signed arithmetic, and check zero divisors, signed boundaries,
short-circuit evaluation, malformed graphs, and exact resource limits.

```text
cargo test --locked -p zryna-semantics --test bounded_contracts
cargo test --locked -p zryna-driver --test bounded_return --test checked_emission
```

Run the differential fixtures with the repository-pinned Node and a trusted compiler built from
the revision you want to test. The differential harness executes checked-in ordinary source and
compares results with literals fixed before any backend runs. It intentionally does not use the
proof checker as the expected-value producer. The first reversed withdrawal witness is balance 1
and amount 0. Its paired target runs return −1 for the reversed body and 1 for the corrected body.
A separate fixture checks all 66 admitted pairs with `0 <= amount <= balance <= 10`. For each
amount, it starts at equal balance and amount and counts the exact results as balance increases.
It computes the expected result by incrementing from zero.

On Linux x86-64 with the documented native-run toolchain:

```bash
node tests/bounded-arithmetic-backends.mjs "$(realpath target/debug/zryna)"
```

On Windows x86-64:

```powershell
node tests/bounded-arithmetic-backends.mjs (Resolve-Path .\target\debug\zryna.exe).Path
```

The fixture observes JavaScript, core WebAssembly and native on Linux, and JavaScript and core
WebAssembly on Windows. It checks signed wrapping for addition, subtraction, negation and a
product that a JavaScript `Number` cannot represent exactly. Its signed index predicate covers
zero length and indices just below and at the maximum signed length. The `data-ownership-v1`
fixtures check fixed-array literal access and the existing typed dynamic vector bounds trap.
The Windows run also checks rejection of `native` and `all` execution with no run bundle.

### Replay explicit guards

The [guard harness](../tests/bounded-arithmetic-guards.mjs) runs a separate
[ordinary scalar fixture](../tests/bounded-arithmetic-fixtures/guards.zry) on the same target
matrix. Pass the same absolute compiler path as above.

```text
node tests/bounded-arithmetic-guards.mjs ABS_ZRYNA
```

The division predicate reports whether a nonzero divisor avoids the minimum-signed-integer
case divided by −1. The bounds predicate reports index eligibility. The addition and withdrawal
functions return 0 when the guard refuses the inputs, 1 when the admitted arithmetic matches
the literal result supplied by the harness, and 2 when it differs. Refused addition cases
supply the wrapped value to expose an implementation that skips the guard. A separate case
supplies an incorrect expected sum to exercise the mismatch verdict. The harness compares every
typed result with a fixed expected verdict.

These observations cover explicit branches written in `control-flow-v1`. The division and
bounds predicates perform no division or memory access. Executing checked-contract syntax or
inserting guards from semantic evidence requires separate activation review and target replay.
