# Checked contracts migration guide

**Proposed.** The [checked contracts v1 proposal](../spec/language/CHECKED_CONTRACTS_PROPOSAL_V1.md)
is under design review for [#616](https://github.com/zryna/zryna/issues/616). This guide uses
typed design notation and current, independently executable legacy examples. Released
profiles require no migration.

## Keep the existing profile

Keep the profile and target selection your project already uses. The default scalar profile and
`control-flow-v1` retain their wrapping integer results, Boolean boundary behavior and existing
syntax admission. `data-ownership-v1` and `bounded-generics-v1` retain their respective scalar,
ownership and controlled trap contracts. For example, a legacy addition of `2147483647` and `1`
still produces `-2147483648`. Ordinary `ControlFlowV1` division remains unsupported.

## Draft the intended domain and result

Start with a typed requirement over the values that already cross the function boundary. The
following function body uses ordinary `control-flow-v1` syntax.

```ts
export function withdraw(balance: i32, amount: i32): i32 {
  return balance - amount;
}
```

The intended unit in this design is `cent-usd` for both inputs and the result. The domain is
`0@cent-usd <= amount <= balance`, expressed as two comparisons plus an explicit nonnegative
balance check. The intended postcondition is `result >= 0@cent-usd`. The final comparison reads
the actual body result. The type, domain, and intended result should be recorded together in
review. This example has a representable mathematical difference because both input values are
nonnegative and ordered. Validating unsigned-looking input types alone would miss a reversal of
the subtraction.

| Design example | Input and outcome |
| --- | --- |
| Exact withdrawal | Balance 10 and amount 7 authorize the body and yield 3. At balance 7 and amount 7 the result is zero. |
| Domain violation | Balance 7 and amount 8 fails the entry guard before the body. |
| Wrong expression | The reversed subtraction returns −3 for balance 10 and amount 7. Replaying a validated reachable witness identifies the failing postcondition. |
| Intentional truncation | Division of −7 cents by 3 gives −2 cents. Checking the divisor before reaching division gives an ordinary precondition failure for zero. Division reached with zero yields the defined arithmetic failure. |
| Unit mismatch | Comparing cents with seconds is a compile-time error at the mismatched operand. |
| Overflow | The contract operation `x + 1` at `x = 2147483647` fails. The existing body operation at the same values still wraps. |

If an invariant is nominated at a loop header, it must hold on entry and at every following
condition test. For a loop that stops at `i === N`, use an inclusive header predicate such as
`0 <= i && i <= N` and verify the loop's checkpoint limit. A later profile with fixed arrays
would need a strict `inBounds(i, N)` fact for an access, with the bound tied to the actual
array layout.

In a future approved profile, review the desired enforcement for each obligation. A proof must
cover every reachable state where it is used. An explicitly chosen runtime guard is a check at a
defined boundary with a predictable maximum cost and an observable failure. An unresolved result
leaves the requirement open. Keep existing application-level error behavior while this design
is under review. Different callers may rely on an ordinary error return for overdraws.

## Replay the compatibility fixtures

From the repository root, use the repository-pinned Node version on Linux and Windows.

```text
node --test tests/checked-contracts-proposal-v1.test.mjs
```

This executes typed proposal records against an independent mathematical fixture oracle,
including source spans, guard order, exact arithmetic, and the first exceeded limit.
The oracle renders closed expression tuples in preorder and stops at the first excess node.
When that node is composite, its synthetic span marks the opening token. The oracle never
executes example source. Its legacy crosswalk pins arguments and results to the existing
owner registries.

The activation fixtures validate the full input shape, then copy only referenced entry arguments
and header locals. Predicates share their checkpoint's snapshot. A return adds one captured
result. The tests count actual scalar copies and expression visits and check the proposed
265-copy and 8,704-node ceilings. The fixtures supply the header bounds and the body outcome.
Compiler proof of header reachability, snapshot placement, and compiled guard behavior requires
executable profile evidence.

Use the owning compiler conformance lanes for real legacy target observations. Linux runs
JavaScript, core WebAssembly, and admitted Linux x86-64 native cases. Windows runs the portable
JavaScript and WebAssembly cases and checks the existing rejection of native execution where
the owning lane exposes it. Windows native run or all-target run is rejected with `ZRYNA-N4002`
where applicable. Native object builds are a separate boundary.

| Legacy profile | Existing owner and replay |
| --- | --- |
| Default `i32` profile | [M1 conformance](M1_CONFORMANCE.md), `pnpm m1:check` |
| `control-flow-v1` | [M2 conformance](M2_CONFORMANCE.md), `pnpm m2:check` |
| `data-ownership-v1` | [M3 conformance](M3_CONFORMANCE.md), `pnpm m3:check` |
| `bounded-generics-v1` | [M7 generic conformance](M7_GENERIC_CONFORMANCE.md), `node scripts/run-m7-generic-acceptance.mjs --evidence ABSOLUTE_OUTPUT --expected-source-revision FULL_SHA` |

Proposal replay establishes review expectations. Cross-target draft execution, guarded outcome
transport and malformed IR rejection require a subsequent implementation and both-host evidence.
Version and freeze approved fixtures alongside the eventual compatibility decision in
[#425](https://github.com/zryna/zryna/issues/425). Join execution and cost evidence to the exact
candidate under [#418](https://github.com/zryna/zryna/issues/418).
