# ADR 0020: fixed share targets and per-cycle drawdown observation

- Status: Accepted (owner acceptance 2026-12-17 at `64a0e66`)
- Date: 2026-12-16
- Amends: ADR 0018 and ADR 0019 (M06 cycle behavior), ADR 0015 and ADR 0016 (where drawdown state is updated)

## Context

Two M06 behaviors differed from what M04 and M05 describe.

1. The live cycle recomputed its share target from the latest price and equity every day, so it traded small amounts while the signal was unchanged. The M05 engine fixes the shares when a target is issued. Paper results were therefore not an out-of-sample test of the backtested rule.
2. The drawdown rule ran only when an order was proposed, so a loss during a quiet holding period neither latched the kill switch nor moved the peak. Once latched, the cycle refused before reaching the strategy, which also blocked exits that M04 selection (g) allows.

## Decision

**Fixed targets.** A target is a set of whole shares. It is issued when its key changes: strategy id, version and parameters, signal weights, position cap, cash reserve or strategy budget. Limits are compared by value, so rewriting `100000` as `100000.00` changes nothing. Price and equity are not in the key. An open target is pursued each session and settles as `COMPLETE`, as `CONSTRAINED` when nothing more can be ordered, or as `EXPIRED` after 20 sessions, as in M05. Remaining buys stay within the position cap at the current limit. The target is stored in the cycle record, so the execution schema is unchanged. A new target is also saved in its own `TARGET_ISSUED` record before any order is submitted; if that write fails, nothing is submitted. A malformed stored target fails closed.

**Drawdown observation.** Every cycle that reaches a fresh open-market snapshot applies the drawdown rule to the account, through the same function the evaluator uses. The observation can raise the peak or latch the switch. It cannot arm or clear anything. A latch from an observation has `latched_at` but no `latched_decision_id`. If the observation is invalid, stale or not durable, the cycle refuses with `RISK_UNAVAILABLE`.

**Latched cycles.** A latched switch blocks buys but no longer ends the cycle. A strategy exit still needs an M04 approval and M06 authorization. The kill switch never sells by itself. A new target whose buys are blocked is not adopted; it is sized again after the owner re-arms. Latched sessions do not count toward an open target's 20 sessions and never settle it as `CONSTRAINED`, so a part-filled buy resumes toward its original shares after re-arming, within the position cap.

## Consequences

- The first cycle after this change has no stored target, so it issues one and may resize an existing holding once. A crash between submitting an order and writing the final cycle record does not lose the target.
- A buy that is already open when the switch latches is not cancelled by the cycle and may still fill that day. This needs a same-day rerun while the earlier order is open. `trade:stop` cancels it.
- The drawdown check runs once per cycle, not continuously. Days without a cycle are not checked.
- The M05 engine still applies the drawdown rule only when it proposes an order, so live trading can latch, and then block re-entry, where a backtest would not.
