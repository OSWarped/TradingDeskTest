# ADR 0001: Modular monolith

- Status: Accepted
- Date: 2026-12-03

## Decision

Use a modular monolith with explicit capability boundaries, inward dependencies, interface-owned integrations, and one composition root.

## Rationale and consequences

This keeps deployment and transactions simple while preserving testability and a future extraction path. Boundaries require ongoing discipline; a distributed-services framework is intentionally deferred.
