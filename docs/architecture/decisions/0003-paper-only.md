# ADR 0003: Paper-trading-only policy

- Status: Accepted
- Date: 2026-12-03

## Decision

Permit only `PAPER` execution mode. Reject every other mode at configuration validation. Do not add live endpoints, credentials, or real-money pathways.

## Rationale and consequences

Research must mature under controlled simulation before any separately governed policy could be considered. This decision is an architectural safety boundary, not a claim that future paper execution is already implemented.
