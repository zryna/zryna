# Recover an input and check it forward

If one addend is 2 and the sum is 4, which number is missing? Now try the same question
with motion. A cart starts at zero and reaches 16 cm after four seconds. Its acceleration
is 1 cm/s². What was its starting velocity?

[Try the examples in a browser](https://zryna.com/guides/motion/) or follow the steps below.
[The program](main.zry) solves both problems using the existing [M2 scalar
profile](../../spec/language/CONTROL_FLOW_MODULES_V1.md). Run these Bash commands from
the compiler checkout after [setup](../../docs/GETTING_STARTED.md). Use Node.js 22.22.1
and a fresh output name for each run. The examples use core WebAssembly. Substitute
`javascript` for a second portable target or `all` on a supported Linux x86-64 machine
with the [native toolchain](../../docs/CLI.md#targets).

## Solve the sum

```bash
NODE="$(node -p 'process.execPath')"
cargo run --locked -p zryna -- run examples/motion/main.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name missing-1 \
  --export missingAddend --arg=i32:2 --arg=i32:4
```

Expect `webassembly: i32 2`. Subtract the known addend from the total. Now put that
answer back into the original equation.

```bash
cargo run --locked -p zryna -- run examples/motion/main.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name check-1 \
  --export sumMatches --arg=i32:2 --arg=i32:2 --arg=i32:4
```

Expect `webassembly: bool true`. Change the second argument to 3 and use a fresh name
to get `false`. Both operations follow signed 32-bit wrapping rules. For example,
`missingAddend(1, -2147483648)` returns `2147483647`. The forward check holds modulo
2³² even when ordinary integer subtraction would exceed the type's range.

For ordinary integer equality, [solve a × x + b = c](LINEAR.md). The program
checks an optional guess and rejects a false match caused by wrapping. It also
distinguishes an exact answer outside the input range from a fractional answer.

## Track a cart without rounding

Assume constant acceleration and one-second intervals. Over an interval, the average
velocity is halfway between its start and end velocities. Store position in **half
centimeters** so each step adds the sum of the two velocities. That keeps odd
accelerations exact without division. Start at 2 cm/s with acceleration of 1 cm/s².

| Second | End velocity (cm/s) | Position (half cm) | Position (cm) |
| ---: | ---: | ---: | ---: |
| 0 | 2 | 0 | 0 |
| 1 | 3 | 5 | 2.5 |
| 2 | 4 | 12 | 6 |
| 3 | 5 | 21 | 10.5 |
| 4 | 6 | 32 | 16 |

```bash
cargo run --locked -p zryna -- run examples/motion/main.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name forward-1 \
  --export halfCentimeters --arg=i32:2 --arg=i32:1 --arg=i32:4
```

Expect `webassembly: i32 32`. Independently check the loop with the constant-acceleration
formula for twice the position, `2 × initial × seconds + acceleration × seconds²`.

## Work backward from the destination

```bash
cargo run --locked -p zryna -- run examples/motion/main.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name inverse-1 \
  --export initialVelocity --arg=i32:32 --arg=i32:1 --arg=i32:4
```

Expect `webassembly: i32 2` in cm/s. For positive time, each additional cm/s raises the
result by exactly `2 × seconds` half centimeters. The search can stop once it passes
the target. Try 33 instead of 32. The next reachable position is 40, so 33 has no
exact solution in this model.

The example accepts initial velocities from −100 to 100 cm/s, acceleration from −10 to
10 cm/s² and times from 0 to 60 seconds, all integers. Velocity magnitude stays at most
700 cm/s and twice the position stays within ±48,000. The search tests at most 201
velocities and never subtracts an arbitrary target from a position.

| Function | Result | Meaning |
| --- | ---: | --- |
| `halfCentimeters` | 48001 | Input outside the model |
| `initialVelocity` | 101 | No exact velocity in range |
| `initialVelocity` | 102 | Invalid acceleration or time |
| `initialVelocity` | 103 | At time zero every allowed velocity reaches zero |

These codes belong to this example only. A position can be negative, and a zero
velocity is an ordinary solution. Run `cargo test --locked -p zryna --test motion`
to check the fixed examples, signed limits, invalid inputs and zero-time cases.

## Read the result from a program

[The example data](cases.json) contains the exact source path, profile, parameter order
and 26 typed observations. Each `args` array contains signed `i32` values. Use the
argument order for that export and keep the result type when comparing answers.
For example, a Boolean `true` differs from the integer `1` even if a target represents
both with the same bits.

```bash
cargo run --locked -p zryna -- run examples/motion/main.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name inverse-json-1 --json \
  --export initialVelocity --arg=i32:24 --arg=i32:2 --arg=i32:6
```

Check for exit status zero, `ok: true`, no diagnostics and the requested target.
In the `results` array, the returned `outcome.value` must equal the case's `expected`
object, here `{"type": "i32", "value": -4}`. The cart starts by moving backward,
turns around and reaches 12 cm after six seconds. A rejected command or a trap has no
returned answer. Never treat either as the integer zero.

The integration test compares the data with independent expectations and exercises each
call through the public CLI. The file belongs to this example and defines no compiler
protocol or installed package requirement.

## Find both the velocity and the acceleration

What if the acceleration is also unknown? [Use two readings](FIT.md) to recover
both values as reduced fractions and predict a third position. The example
also checks whether the measurements conflict or leave multiple answers.
