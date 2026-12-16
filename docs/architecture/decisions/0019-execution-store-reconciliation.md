# ADR 0019: execution store and reconciliation

- Status: Accepted (M06 owner acceptance 2026-12-15 at `9349ec1`)
- Date: 2026-12-15

## Context

Paper-order submission and fills cross process boundaries. Restart safety requires durable intent, submission state, fill observations, owner controls and a single-cycle lease.

## Decision

M06 uses a separate SQLite database in rollback-journal `DELETE` mode with `synchronous=FULL`, a 64 MiB page budget and a 3,650-day configured retention. It is outside the operational data roots and distinct from the market and risk databases. Requests are unique by risk decision and client order id. Order events, cycle records and owner actions are append-only except for bounded retention below the recorded horizon. A row lease prevents concurrent cycles, while a durable completed-session check prevents a second successful cycle for the same market session.

Every cycle reconciles before signaling. `SUBMITTING` requests resolve only through client-order-id lookup. Active `SUBMITTED` requests are refreshed individually by deterministic client order id; terminal requests leave the refresh set while their latest filled quantities continue to derive expected SPY holdings. Provider positions and open orders are reread after order reconciliation. Any SPY position not explained by recorded fills, any short SPY position, or any foreign open order fails closed. Positions in other symbols are reported but do not affect the fixed $100,000 strategy budget.

`trade:stop` durably stops cycles and cancels only open `td6-` orders. `trade:resume` is an owner-confirmed recorded action. Neither is reachable from strategy input. Canonical export hands cycle, request and fill records to M07 without computing performance.

## Consequences

Restart behavior depends only on durable records and provider reconciliation. This does not adopt WAL or resume the paused storage track.
