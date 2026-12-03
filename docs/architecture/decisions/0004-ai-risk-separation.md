# ADR 0004: Separate AI proposals from risk authorization

- Status: Accepted
- Date: 2026-12-03

## Decision

Treat AI output as untrusted proposals. Require a distinct deterministic, fail-closed risk decision and attributable authorization record before creating an execution request.

## Rationale and consequences

Probabilistic instructions cannot enforce financial invariants. Contracts and modules must preserve this boundary; availability failure means rejection, never bypass. Milestone 00 defines vocabulary only and implements no risk engine or execution path.
