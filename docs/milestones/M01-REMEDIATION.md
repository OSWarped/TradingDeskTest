# Milestone 01 remediation

The independent review returned `REMEDIATION_REQUIRED` for **M01-01 (High)**. It requested January 1–3 and received an invalid January 9 bar followed by a January 2 bar. The first bar had a high of 1, a low of 50, and zero volume. The original adapter accepted both bars. The reproduced fixture now fails with the sanitized, nonretryable `invalid_response` error.

## Validation policy

Alpaca documents ascending sort, inclusive start and end, and the bar timestamp as the interval's left edge. Its stock-bar aggregation guidance describes nonzero OHLC and volume. The reader requests ascending sort and validates each normalized observation timestamp against the inclusive bounds. Strict increase rejects duplicate and descending observations. Gaps and boundary matches are valid. The adapter checks the observation timestamp and does not impose an extra requirement on the bar's closing time. [Historical bars reference](https://docs.alpaca.markets/us/reference/stockbars) · [Alpaca market data FAQ](https://docs.alpaca.markets/us/docs/market-data-faq)

Every OHLC value must be positive. High must be at least low, and open and close must fall within that range. Flat prices and any positive volume within the existing integer representation are valid. The adapter rejects the entire page upon a validation failure and does not retry it. Page sizes, continuation token rules, and empty-page behavior retain their existing limits. Validation is per page. A caller combining pages is responsible for checking ordering and duplicates across page boundaries. The diagnostic consumes one page.

## Exact comparisons

The price helper compares significant digits and decimal magnitude from the original numeric tokens. It only converts the bounded exponent metadata to a number. Magnitude differences require no digit expansion, and equal-magnitude comparisons pad only to the longer significand. The existing 128-character token limit and three-digit signed exponent syntax bound the work. Equivalent scales and exponent forms compare as equal. No dependency was added.

Historical timestamps retain up to nine fractional digits. Offset normalization preserves the fractional digits, and ordering compares whole seconds followed by the exact fraction with right-zero padding. A one-nanosecond interval violation is rejected even when both values fall in the same millisecond.

## Verification and remaining limits

The 52 existing tests were preserved without fixture corrections. The resulting 78 tests across eight files passed, including the original malformed page, independent price and volume failures, ordering, inclusive bounds, timezone offsets, decimal precision, and a production diagnostic subprocess with an injected response. The diagnostic returned exit code 1 with a sanitized validation error and no success summary. Formatting, lint, type checking, tests, build, and the combined check passed.

Independent reverification verified M01-01 as resolved and returned `APPROVAL_RECOMMENDED_WITH_DEFERRED_ITEMS`. All 78 tests, including the 21 M00 regression tests, passed. The owner approved Milestone 01 on 2026-12-03. Authenticated status is `VERIFIED` based on the [actual diagnostic run by the owner](M01-PROVIDER-CONNECTIVITY.md#owner-executed-authenticated-diagnostic). DI-03 and DI-04 are satisfied for the Alpaca adapters and remain requirements for future integrations. DI-05 remains open for arithmetic, rounding, and scale enforcement.
