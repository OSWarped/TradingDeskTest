# ADR 0007 — Validate provider data at the boundary

Validate requested symbols, times, limits, tokens, and consumed response members. Strip fields outside the domain projection. Preserve decimal broker strings and recover source tokens for numeric market data using the Node.js JSON reviver context. Convert timestamps to UTC with their original fractional digits. Return one bounded page at a time and represent absent market observations explicitly.
