# ADR 0018: deterministic paper execution authorization

- Status: Proposed (M06 implementation)
- Date: 2026-12-15

## Context

A trade proposal and even an approved M04 evaluation are not executable authority. M06 must place only attributable paper LIMIT/DAY orders, without permitting a strategy or transport caller to bypass the durable decision record.

## Decision

The pure M06 authorizer accepts a proposal only after the M04 decision is read back, its record and snapshot hashes verify, its outcome is approved, and its canonical proposal, policy version and configuration hash match. Strategy, initiating-event and correlation attribution are mandatory. Authority expires after 30 seconds, is refused while trading is stopped, and is unique per decision.

The resulting `ExecutionRequest` is persisted as `SUBMITTING` before any provider call. Its client order id is `td6-` plus the first 40 hexadecimal characters of SHA-256 of the decision id. The submitter accepts only a request read back from the execution store. It never accepts a bare proposal or decision.

Only `https://paper-api.alpaca.markets` is constructible for orders. The fixed body contains symbol, whole-share quantity, side, `limit`, `day`, cent limit price and client order id. Redirects and non-paper credential prefixes are refused. POST is never retried. An uncertain submission remains `SUBMITTING`; reconciliation queries by client order id and either records the found order, records definite non-submission, or fails closed.

## Consequences

Crashes cannot silently create duplicate orders. A stale or altered decision cannot execute. M06 remains paper-only and makes no profitability claim.
