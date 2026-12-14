# Find two unknowns from two readings

A cart leaves the origin. After one second it is at 1.5 cm. After two seconds
it is at 3.5 cm. Assuming constant acceleration, **where will it be after
three seconds?**

First find the initial velocity and acceleration. Then use those values to
advance the cart one second at a time. [fit.zry](fit.zry) does both tasks.
It imports [fraction.zry](fraction.zry) to keep the answers exact.

## Run the model

Use a [prepared compiler checkout](../../docs/GETTING_STARTED.md) and Node.js
22.22.1. Run these Bash commands from the repository root. The four arguments
are time, position, time, position. Times are whole seconds. Positions count
**half-centimetres**, so enter 3 for 1.5 cm and 7 for 3.5 cm.

```bash
NODE="$(node -p 'process.execPath')"
readings=(--arg=i32:1 --arg=i32:3 --arg=i32:2 --arg=i32:7)
run_readings() {
  local field="$1"
  shift
  cargo run --locked -p zryna -- run examples/motion/fit.zry \
    --profile control-flow-v1 --target webassembly --node "$NODE" \
    --name "read-$field-$$" --export "$field" "${readings[@]}" "$@"
}
run_readings fitStatus
```

Expect `webassembly: i32 1`. Always check this status first. Each output name
is create-only. Use a new name suffix if you repeat a command in the same shell.

| Status | Meaning | What to do |
| ---: | --- | --- |
| 1 | Exactly one model fits | Read both fractions and check the observations. |
| 2 | More than one model fits | Supply a different, positive observation time. |
| 0 | The readings conflict with each other or the starting position | Check the measurements and units. |
| −1 | At least one input is out of bounds | Check times and positions before solving. |

Each of the two times must be in `0..20` and each input position in `−3000..3000`,
including the endpoints. The prediction time must also be in `0..20`. These bounds
apply to observations. A later prediction can fall outside the observed range.
The model allows negative velocities and reversals. It does not apply the smaller
integer velocity and acceleration limits of [the first exercise](README.md).

```bash
run_readings velocityNumerator
run_readings velocityDenominator
run_readings accelerationNumerator
run_readings accelerationDenominator
run_readings positionNumerator --arg=i32:3
run_readings positionDenominator --arg=i32:3
```

Read the six integers in pairs.

| Quantity | Numerator | Denominator | Result |
| --- | ---: | ---: | --- |
| Initial velocity | 5 | 4 | 5/4 cm/s |
| Acceleration | 1 | 2 | 1/2 cm/s² |
| Position after 3 s | 6 | 1 | 6 cm |

The output position is in **centimetres**. Every valid denominator is positive
and the numerator carries the sign. Zero is `0/1`. A pair of `0/0` indicates
that no single answer is available or that the prediction time is invalid.
Do not divide by that denominator.

## Check the model by hand

Write `v` for the initial velocity and `a` for the acceleration. The position in
centimetres is `v t + a t² / 2`. Using half-centimetres for the readings gives
the equivalent equation `2 t v + t² a = h`.

1. At 1 s, `2v + a = 3`. At 2 s, `4v + 4a = 7`.
2. Subtract twice the first equation from the second. That leaves `2a = 1`.
3. Substitute `a = 1/2` back into the first. Now `2v = 5/2`, so `v = 5/4`.
4. The cart moves 1.5, 2 and 2.5 cm in successive seconds. The running
   positions are 1.5, 3.5 and **6 cm**. Both input readings agree.

These are exact predictions under the constant-acceleration assumption. Two
readings alone cannot establish that a physical cart actually obeys the model.
A third measurement lets you test that assumption.

## Try other readings

| Four inputs | Result |
| --- | --- |
| `2, 7, 1, 3` | Same model in reverse input order |
| `2, 12, 4, 32` | Initial velocity 2 cm/s and acceleration 1 cm/s² |
| `1, -6, 3, -6` | Initial velocity −4 cm/s and acceleration 2 cm/s². The cart turns around. |
| `0, 0, 4, 32` | The first observation repeats the known origin. More data is needed. |
| `3, 12, 3, 13` | A cart cannot occupy two positions at one instant. |

## Why the arithmetic stays exact

The program multiplies both unknowns by the same signed scale
`D = 2 t₁ t₂ (t₂ − t₁)`. The scaled velocity is `V = h₁ t₂² − h₂ t₁²`.
The scaled acceleration is `A = 2 (t₁ h₂ − t₂ h₁)`. A unique solution
requires distinct positive times. The program checks that before computing
fraction parts.

The input bounds give `|D| ≤ 32,000`, `|V| ≤ 2,400,000` and `|A| ≤ 240,000`.
After `k` steps the absolute scaled velocity is at most `|V| + k |A|`.
The absolute scaled half-position is at most `2 k |V| + k² |A| ≤ 192,000,000`.
These bounds also cover the partial sums in the update. All fit in a signed
32-bit integer.

The scalar profile provides multiplication and subtraction. It has no division
or remainder operator. The helper subtracts doubling chunks and uses Euclid's
algorithm to reduce the fraction. It doubles a positive chunk only when
`chunk ≤ left − chunk`. The new chunk fits in `left`. Each subtraction shrinks
the remainder, and each Euclidean step shrinks the positive divisor.

See [39 typed examples](fit-cases.json) for exact export names, argument order and
expected outcomes. Run `cargo test --locked -p zryna --test motion` to check all three
lessons on JavaScript and core WebAssembly, plus native on Linux x86-64 GNU.
