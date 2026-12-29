# Checked preconditions, postconditions and invariants v1 proposal

**Proposed for design review.** Contract identity: `zryna.checked-contracts.draft.v1`.
This issue ([#616](https://github.com/zryna/zryna/issues/616)) defines a typed model and review
fixtures. The identity is for this proposal and its fixtures. Selecting a language profile, syntax
or ABI requires a separate review. The examples use mathematical notation for typed metadata.

## Admission and ownership

The candidate is a separately versioned profile for pure scalar functions, with existing
[ControlFlowV1](CONTROL_FLOW_MODULES_V1.md) v1 body operations as the migration baseline.
An existing build, including one choosing a different explicit profile, does not discover contracts
from comments, file names, manifests, inferred units, dependencies, or tooling messages.
The proposal reserves no keywords, introduces no CLI selector, and decides no source grammar.
The profile, provider version, IR format, outcome transport and target activation must be admitted
together before any executable support is advertised.

Semantics resolves exact declaration and value identities, contract types, checkpoints, and source
spans. The mandatory IR verifier independently checks the version, complete obligation inventory,
types, limit accounting, checkpoint placement, and evidence or retained guard on every applicable
path. Raw or stale metadata cannot suppress a guard. Proof inputs bind the body/IR identity,
source revision, types and units, obligation and checkpoint, assumptions, and limits. A backend
consumes only a sealed result and cannot infer new assumptions or move, duplicate or omit a guard
through a potentially observable failure. An unrecognized version, bad seal, invalid guard plan
or unsupported target fails closed before artifact publication.

## Values, types and expressions

Contract expressions have exact `bool` or `i32@U` type. `i32` abbreviates `i32@one` (dimensionless).
The signed range is −2,147,483,648 to 2,147,483,647 inclusive. A unit is an explicitly declared
nominal identity scoped to the defining module and version, with a case-sensitive ASCII name of
1–32 lower-case letters, digits or hyphens starting with a letter. `one` is reserved. Unit tags
constrain the expression even when equal-size machine carriers are used. Literals explicitly carry
their type and unit. Unit declarations attach to semantic binding identities, including the
result, and remain fixed across snapshots. Body operators retain their original types and
meaning. Contract expressions require explicit units and exact types, with no conversion,
scaling, truthiness, dimension inference or coercion. A tagged zero is a different type
from dimensionless zero.

| Expression | Type rule | Value and failure | Cost and primary span |
| --- | --- | --- | --- |
| Literal or snapshot reference | Exact declared scalar type | Load a copied value. Integer literal outside the signed range is rejected. Unknown or unavailable binding is rejected. | One visit. Highlight the literal or reference. |
| `+`, binary `-` | Equal integer units, same result unit | Compute the exact mathematical result. Below minimum or above maximum fails as overflow. | One operation after both operands. Overflow points to the whole operation. |
| Unary `-` | Any integer unit, preserved | Compute exact negation. Negating the signed minimum fails as overflow. | One operation after the operand. Overflow points to the whole operation. |
| `*` | At least one dimensionless integer. Preserve the other unit. | Compute the exact product and check the signed range. | One operation after both operands. Overflow points to the whole operation. |
| `/` | Integer numerator and dimensionless integer divisor. Preserve the numerator unit. | Fail for zero divisor. Otherwise divide toward zero, including negative operands. Minimum divided by −1 fails as overflow. | One operation after both operands. Zero points to the divisor expression. Overflow points to the whole operation. |
| `<`, `<=`, `>`, `>=` | Equal integer units, result `bool` | Signed comparison. | One comparison after both operands. |
| `===`, `!==` | Both `bool` or equal integer units, result `bool` | Exact equality or inequality. | One comparison after both operands. |
| `!`, `&&`, `\|\|` | Boolean operands and result | Negation, short-circuit conjunction or short-circuit disjunction. A false left conjunction or true left disjunction skips the right operand. | One operation plus visited operands. |
| `inBounds(i, N)` | Dimensionless integer `i`, static natural length `N` in `[0, 2147483647]`, result `bool` | `0 <= i < N` using a signed comparison. Zero length always yields false. This queries a bound without performing a read. | One bounds test after evaluating `i`. Invalid length points to `N`. A false root points to its predicate. |

To use an `inBounds` fact about an actual fixed-array access, the verifier must authenticate `N`
against that specific array's sealed layout and the index's exact SSA value. An array-enabled
profile would require separate composition review. A numerical bound alone confers no access
authority and removes no existing bounds check.

Evaluate every reached node left-to-right, once per evaluation. Eager operations evaluate both
operands before checking their operator, so an earlier operand failure wins over a later operand
failure or a failure at the operator. Short-circuiting skips evaluation only. Static validation
still inspects the complete tree, including a skipped branch. Type or unit errors point to the
first offending operand in source order (to the right operand for an otherwise well-formed
mismatch). No arbitrary function calls, memory reads, mutable access, assertions as values, loops
inside predicates, recursion in predicates, allocation proportional to inputs, FFI, imports,
effects or capability grants are expressible. `inBounds` is a fixed primitive.

## Obligations and order

Each obligation has one Boolean expression and a source identity. At the same checkpoint,
evaluate obligations in source order and stop on the first false predicate or undefined
arithmetic. A true result continues. Failure prevents all later guard or body evaluation at that
boundary. A function body may still fail or diverge according to its separately selected body
profile.

| Obligation | Input values and checkpoint | If false | Maximum guard work at one checkpoint |
| --- | --- | --- | --- |
| `requires` | Copy the referenced entry arguments after the normal argument and ABI checks. Run once before the first body operation. | Signal `zryna.trap.contract-precondition-v1` at the full predicate. A caller outside the declared domain does not enter the body. | 4 predicates, 256 visited expression nodes, at most 8 copied entry scalars |
| `ensures` | Read immutable copies of the same entry arguments and a single captured scalar return value. Run after the normal return expression has completed and before any caller observes the value. | Signal `zryna.trap.contract-postcondition-v1` at the full predicate. A body failure or divergence bypasses the return guard. | 4 predicates, 256 nodes, one copied result |
| `invariant` | Read entry arguments and current definitely initialized scalar bindings at its nominated loop header. Run before the condition, on initial entry and every backedge, including the final condition test. Abrupt exit has no extra header check. | Signal `zryna.trap.contract-invariant-v1` at the full predicate. A failed initial check prevents evaluation of the condition and first iteration. | 4 predicates, 256 nodes, at most 8 copied header scalars |

Precondition facts may flow into the body only after the check or an independently justified
discharge. A loop invariant can be used only on paths where it holds at the nominated header.
Later guards may assume earlier successful predicates at that same checkpoint. No fact is
available before its checkpoint. An invariant never assumes itself on initial entry. An
inductively proved invariant still requires proof of initial entry and preservation at every
reachable backedge. Earlier successful operations do not make a wrapped body result into a
mathematical integer result.

## Outcomes and limits

| Disposition | Required evidence | Policy |
| --- | --- | --- |
| Rejected | Ill-typed, forbidden, out of bounds for the static format, or a validated admissible counterexample to a postcondition or invariant. An independently established empty entry domain also rejects. | No artifact. A well-typed precondition may evaluate to false for individual caller arguments by design. |
| Proven | Verified evidence that the predicate is defined and true on every reachable state covered by that discharge. | The verifier may replace its evaluation with zero guard work. A check over a strict subset proves only that subset and licenses no removal at a wider boundary. |
| Unresolved | Incomplete coverage, unavailable evidence, unsupported proof form, timeout, or exhausted proof work. | In proof-only mode reject with `ZRYNA-K1006`. Unknown never authorizes a fact or guard removal. |
| Runtime guard | Explicit guard mode, well-typed and bounded expression, verifiable placement, and no applicable rejection. | Preserve the complete check and its failure outcome. A caller may supply an input that fails a dynamic precondition. Other checks may fail for inputs whose outcomes have remained unresolved. |

Choose proof-only or explicit guard mode per obligation. In the absence of an explicit choice,
use proof-only. A public entry obligation can be discharged only with evidence covering the
full admitted ABI input domain. A private call may use facts justified at that exact call site.
A precondition cannot license its own discharge.

A counterexample must replay from an admissible input and reach the same checkpoint and first
failure under these rules. A test tuple alone, a host-language exception, or a timeout is no
substitute for evidence. Source checking does not execute arbitrary source code to establish
a proof. [#617](https://github.com/zryna/zryna/issues/617) owns any future bounded checker,
finite coverage evidence, replay and deterministic proof budgets. This proposal assigns it no
general proof authority.

The exact proposed format limits are inclusive. A function may contain 16 predicates total,
with at most 4 each for entry and return and 4 per each of at most 2 invariant headers.
Each predicate is a finite tree of at most 64 nodes and depth at most 16 (a leaf has depth one).
The length operand of `inBounds` counts as a node. Both sides of a short-circuit operator count
toward format limits. There are at most 8 distinct referenced entry arguments and 8 distinct
referenced header bindings per header. Charge one evaluation step per visited node, including
a reached bounds length literal. The verifier must bound all nominated header visits combined
by 32 per function activation, counting initial, backedge and terminating visits. Failure to
establish that bound rejects admission even in guard mode. Nested loops count all visits in
all iterations. Thus a function activation visits at most 8,704 expression nodes for guards
((1 entry + 32 header + 1 return) × 4 × 64) and copies at most 265 scalar snapshots
(8 entry + 32 × 8 header + 1 result). These are work bounds for contracts per activation,
separate from the inherited body/call work. The first excess static item rejects before execution. Depth and node limits use preorder
traversal. Capture limits count each distinct binding at its first occurrence. Source byte
budgets remain owned by the selected profile and the source foundation.

## Diagnostics and runtime outcomes

The following are proposed semantic codes. Their ownership and unavailability in released
compilers are independent of [structured diagnostic transport v2](../diagnostics/STRUCTURED_DIAGNOSTICS_V2.md).
Compiler diagnostics are errors with the exact closed `source` location on the issuing immutable
SourceMap, using half-open UTF-8 byte offsets under [#169](https://github.com/zryna/zryna/issues/169).
Render using that protocol's canonical sort and exhaustion policy. A phase reports at most the
first static failure per predicate in source-order traversal. Enclosing structural limits are checked
before predicate typing, and a malformed or over-limit predicate produces no proof or guard work.
Guidance is inert. Runtime outcomes use a proposed typed observation separate from that transport.

| Code | Primary location | Guidance intent |
| --- | --- | --- |
| `ZRYNA-K1001` | First inadmissible expression or unavailable reference | Use an admitted expression or checkpoint binding. |
| `ZRYNA-K1002` | First type-mismatched operand, mistyped predicate root, or invalid literal/length | Use the required scalar type or a representable literal. |
| `ZRYNA-K1003` | Operand introducing a unit mismatch, including a non-dimensionless index or divisor | Use the same declared unit or a dimensionless operand where required. |
| `ZRYNA-K1004` | First extra node, clause, header, or captured binding. For an unbounded visit count use the first header where the admission bound cannot be established. | Reduce the expression or establish a finite checkpoint bound. |
| `ZRYNA-K1005` | The failed predicate, failing operation or zero divisor at the replayed checkpoint. For an empty entry domain use the last entry predicate in source order, whose prefix includes the full domain restriction. | Inspect the replayed failing input or the admitted domain. |
| `ZRYNA-K1006` | Full unresolved predicate | Establish the claim within the agreed proof bound or request an admitted runtime guard. |

A dynamic zero divisor produces `zryna.trap.contract-divide-by-zero-v1` with the divisor span.
A dynamic overflow produces `zryna.trap.contract-overflow-v1` with the operation span. Those
outcomes take priority over Boolean failure when the expression fails before producing a Boolean.
An observation binds the exact contract version, source revision, obligation kind, outcome identity,
and portable path/byte range. It exposes no snapshot values by default. These are controlled,
non-catchable outcomes within the candidate profile. Signals, raw engine traps, and host exceptions
cannot substitute for an observation.

## Typed examples

The notation `x: i32@cent-usd` denotes a scalar with a contract-only nominal unit. `0@cent-usd`
is a literal of that same type. `result` denotes the single captured normal return.

| Case | Typed bindings and obligation | Expected observation |
| --- | --- | --- |
| Withdrawal | `balance, amount: i32@cent-usd`. Entry requires `balance >= 0@cent-usd && amount >= 0@cent-usd && amount <= balance`. The inherited body returns `balance - amount`. Return ensures `result >= 0@cent-usd`. | `(10, 7)` gives `i32@cent-usd:3`. `(7, 7)` gives zero. `(7, 8)` fails the entry predicate and the body is untouched. With the same entry domain, reversing the subtraction fails the postcondition for `(10, 7)`. A validated reachable witness rejects publication. |
| Invalid divisor | `total: i32@cent-usd; parts: i32`. Entry predicate `total / parts >= 0@cent-usd`. | `(10, 0)` produces `zryna.trap.contract-divide-by-zero-v1` at `parts`. `(10, 2)` passes. An author wanting simple caller-domain failure places `parts !== 0` first. |
| Incompatible units | `cash: i32@cent-usd; elapsed: i32@second`. Predicate `cash >= elapsed`. | `ZRYNA-K1003` at `elapsed` in every target selection, before proof or runtime. |
| Overflow boundary | `x: i32`. Entry predicate `x + 1 >= x`. | `2147483646` passes. `2147483647` produces `zryna.trap.contract-overflow-v1` at `x + 1`; inherited body addition still wraps. |
| Loop range invariant | `i: i32` at a checked header. Predicate `inBounds(i, 3)`. | `0` and `2` pass. `−1` and `3` produce `zryna.trap.contract-invariant-v1` before the condition, if guarded. A loop whose terminating header has `i = 3` needs a weaker invariant such as `i >= 0 && i <= 3` and a separate strict check at an access. |

## Cross-target semantics and review

All admitted targets must produce the fixed typed results and identical ordered guard failures,
code and byte range. This is the proposal's required target behavior. The host matrix below
follows the ordinary scalar execution admission of the migration baseline. Component Model,
WASI, browser-host composition and native FFI each require their own review.

| Operation or rule | JavaScript, Linux and Windows | Core WebAssembly, Linux and Windows | Native x86-64, Linux | Native execution, Windows |
| --- | --- | --- | --- | --- |
| Exact scalar and unit typing | Canonical signed integer and primitive bool at boundary. Units verified before lowering. | Signed i32 values and canonical bool carriers 0/1. Units verified before lowering. | Same i32 and canonical bool carriers. Units verified before lowering. | Unsupported. Preserve `ZRYNA-N4002` for the legacy native run. |
| Checked arithmetic | Exact range checks, including products too large for an exact JS Number. No bitwise narrowing before the check. | Widen add/subtract/multiply/negate and range-check before narrowing. | Widen and range-check before narrowing. No overflow in host signed-width operations. | No execution. |
| Division and bounds | Zero and minimum/−1 checked explicitly. Signed comparison and truncation toward zero. | Same checks before signed division to prevent raw engine traps. Signed index comparisons. | Same checks before division to prevent host faults. Signed index comparisons. | No execution. |
| Short-circuiting and failure | Explicit branches with the typed private observation before the caller observes success. | Explicit branches and typed status observation. | Explicit branches and typed status observation. | No fallback. |
| Compile-time rejection | The same compiler codes and SourceMap spans after target admission. | Same. | Same. | No draft native execution admission. |

The [portable fixture catalogue](checked-contracts-proposal-v1-fixtures.json) contains typed
positive and negative records, a legacy fixture crosswalk and the expected host matrix.
The [migration and replay guide](../../docs/CHECKED_CONTRACTS_MIGRATION.md) identifies the
commands and what they verify. A future implementation needs independent differential target
execution and hostile IR inputs on the specified hosts before activation. Coordinate the
versioned compatibility decision with [#425](https://github.com/zryna/zryna/issues/425) and
exact-candidate compatibility and measured guard costs with [#418](https://github.com/zryna/zryna/issues/418).
This proposal is part of [#608](https://github.com/zryna/zryna/issues/608)'s correctness work.
