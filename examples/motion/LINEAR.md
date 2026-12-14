# Find the input to a linear equation

Two counters are on a table. The rest are in a box. There are four in all.
Write `x + 2 = 4` and subtract 2 from both sides. Check the answer with
`2 + 2 = 4`. Now try three equal bags. Of eight counters, two are on the
table. The equation is `3 × x + 2 = 8`. Each bag holds `(8 − 2) ÷ 3 = 2`.

[Try both examples in a browser](https://zryna.com/guides/compute/) or
[use the Hindi lesson](https://zryna.com/guides/compute/#hindi).
The source in [linear.zry](linear.zry) solves `a × x + b = c` over the
integers with all four inputs restricted to the signed 32-bit range
`−2147483648…2147483647`. This is a program in the existing
[control-flow profile](../../spec/language/CONTROL_FLOW_MODULES_V1.md).
The language's arithmetic still wraps.

## Solve and check a guess

Use a [prepared checkout](../../docs/GETTING_STARTED.md) and Node.js 22.22.1.
Run in Bash from the compiler root. Use a fresh output name for each command.

```bash
NODE="$(node -p 'process.execPath')"
cargo run --locked -p zryna -- run examples/motion/linear.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name status-1 \
  --export linearStatus --arg=i32:3 --arg=i32:2 --arg=i32:8
cargo run --locked -p zryna -- run examples/motion/linear.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name value-1 \
  --export linearInput --arg=i32:3 --arg=i32:2 --arg=i32:8
cargo run --locked -p zryna -- run examples/motion/linear.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name match-1 \
  --export matchesInput --arg=i32:3 --arg=i32:2 --arg=i32:8 --arg=i32:1
```

The results are `webassembly: i32 1`, `webassembly: i32 2` and
`webassembly: bool false`. The equation has one solution. The guess 1
produces 5. Change the final argument to 2 and run under another name to
get `true`. Use `--target javascript` to compare portable execution or
`--target all` on a supported [Linux x86-64 host](../../docs/CLI.md#targets).

| `linearStatus(a, b, c)` | Meaning | Example |
| ---: | --- | --- |
| 0 | No integer satisfies the equation | `3 × x + 2 = 9` or `0 × x + 7 = 8` |
| 1 | Exactly one input | `3 × x + 2 = 8` |
| 2 | Every signed input | `0 × x + 7 = 7` |
| 3 | The exact integer lies outside the signed range | `x − 1 = 2147483647` |

Read `linearInput(a, b, c)` only for status 1. Its fallback is zero,
which is also the right answer for `10 × x − 12 = −12`. The separate
`matchesInput(a, b, c, x)` checks any proposed input. A trap or rejected
request is a failed calculation and has no status value.

## Reject a false match

Evaluate `2 × x − 2147483648 = 2147483646`. For `x = −1` the left side
is −2147483650. It differs from the target by 4294967296, so a comparison
of the low 32 bits alone would succeed. Try the check directly.

```bash
cargo run --locked -p zryna -- run examples/motion/linear.zry --profile control-flow-v1 \
  --target webassembly --node "$NODE" --name wide-1 \
  --export matchesInput --arg=i32:2 --arg=i32:-2147483648 --arg=i32:2147483646 --arg=i32:-1
```

Expect `webassembly: bool false`. The exact equation is `2 × x = 4294967294`.
Its solution, `2147483647`, fits in an `i32` even though the difference
needs 33 signed bits. For an addition, use `a = 1`. Compare this with the
[wrapping sum](README.md#solve-the-sum).

## Why the intermediates fit

1. If `a = 0`, compare `b` with `c`. For `a = 1` compute `c − b`.
   For `a = −1` compute `b − c`. In both subtractions the helper checks
   the applicable bound before evaluating the difference.
2. Otherwise let `step = −|a|`. Keeping the step negative handles
   `−2147483648` directly. Sort `b` and `c` into `low ≤ high`. When
   they straddle zero use `low` and `−high` as the two parts. Otherwise
   `low − high` fits and the other part is zero. Their mathematical
   sum is `−|c − b|`. The program never forms that sum.
3. For each nonpositive part, subtract groups of the step. A chunk starts
   at `step` when `rest ≤ step`. Double only when `chunk ≥ rest − chunk`.
   This ensures the doubled chunk stays between `rest` and zero.
   Each subtraction removes the largest fitting power-of-two group.
   A part contains at most 2³⁰ groups, so at most 30 doublings per search
   and 31 subtractions per part suffice. The remainder is in `(step, 0]`.
4. For remainders `r` and `s`, an exact division needs either two zeros
   or one additional group. Check `r = step − s` to find that group.
   This avoids forming a potentially overflowing `r + s`. For `|a| ≥ 2`
   the quotient magnitude is at most `floor((2³² − 1) / 2) = 2147483647`.
   Both signed results fit. The signs of `c − b` and `a` determine which
   one to return. The final check compares the proposed input with the
   solution, so the product of two arbitrary inputs is never required.

## Check all targets

[72 typed calls](linear-cases.json) cover 24 equations and guesses. Run
`cargo test --locked -p zryna --test motion recover_linear_inputs_without_wrapping`.
The integration test computes the expected results separately in 64-bit
arithmetic, checks the JSON data, and compares each returned scalar from
the public command on JavaScript and WebAssembly, plus native on Linux
x86-64 GNU.
