# ADR 0014: Lossless decimal money

- Status: Accepted (M04 owner acceptance 2026-12-12, effective on M02 approval)
- Date: 2026-12-12

## Decision

Represent every monetary amount, price, quantity and percentage as an exact decimal `units × 10^-scale` on `bigint` (`src/core/money/decimal.ts`). The owner selected an in-house implementation (M04 selection (c)), so the project adds no dependency. `Money` is a currency plus a decimal, and M04 supports only `USD`.

- **Parsing** accepts only canonical strings: an optional leading `-`, no leading zeros, no `+`, exponent, whitespace, bare point or negative zero. Inputs are bounded to 64 characters, 38 significant digits and scale 18. Out-of-bounds input raises `DECIMAL_BOUNDS`; malformed input raises `DECIMAL_INVALID`.
- **Arithmetic.** Addition, subtraction and multiplication are exact. Results are bounded to 80 digits and scale 40. Division requires a target scale and a named rounding mode, and refuses a zero divisor.
- **Rounding** happens only through the named modes `HALF_EVEN`, `TOWARD_ZERO`, `FLOOR` and `CEILING`. Nothing rounds implicitly.
- **No floats.** No operation converts through a JavaScript `number`.

The risk evaluator turns bound violations into `ARITHMETIC_REFUSED` and malformed input into `INPUT_INVALID`. Neither can escape as an approval.

## Risk rounding policy

USD outputs are quantized to cents. Each direction is chosen to work against approval:

- notional, slippage, fees, open-order reservations and the cash reserve round up (`CEILING`);
- cash rounds down (`FLOOR`);
- percentage limits are compared exactly by cross-multiplication, never rounded first.

## Consequences

Provider strings pass through unchanged until they are parsed at the risk boundary. The M02 helper `positive-decimal.ts` keeps its behavior; migrating M02 to this type is out of scope. Fixed-seed property tests cover arithmetic identities and rounding bounds. DI-05 is implemented but awaits independent verification; the owner decides whether it is satisfied.
