# ADR 0019: execution store and reconciliation

- Status: Proposed (M06 implementation)
- Date: 2026-12-15

## Context

Paper-order submission and fills cross process boundaries. Restart safety requires durable intent, submission state, fill observations, owner controls and a single-cycle lease.

## Decision

M06 uses a separate SQLite database in rollback-journal `DELETE` mode with `synchronous=FULL`, a 64 MiB page budget and a 3,650-day configured retention. It is outside the operational data roots and distinct from the market and risk databases. Requests are unique by risk decision and client order id. Order events and owner actions are append-only. A row lease prevents concurrent cycles.

Every cycle reconciles before signaling. `SUBMITTING` requests resolve only through client-order-id lookup. `SUBMITTED` requests are refreshed and their latest filled quantities derive expected SPY holdings. Any SPY position not explained by recorded fills, any short SPY position, or any foreign open order fails closed. Positions in other symbols are reported but do not affect the fixed $100,000 strategy budget.

`trade:stop` durably stops cycles and cancels only open `td6-` orders. `trade:resume` is an owner-confirmed recorded action. Neither is reachable from strategy input. Canonical export hands cycle, request and fill records to M07 without computing performance.

## Consequences

Restart behavior depends only on durable records and provider reconciliation. This does not adopt WAL or resume the paused storage track.
