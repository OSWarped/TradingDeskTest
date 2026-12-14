# ADR 0015: Deterministic fail-closed risk evaluation

- Status: Accepted (M04 owner acceptance 2026-12-12, effective on M02 approval)
- Date: 2026-12-12

## Decision

`evaluateRisk(policy, proposal, snapshot)` in `src/core/risk/evaluator.ts` is a pure function. It reads no clock, network, environment or global state, and it never throws.

### Inputs

- **Proposal.** The input is untrusted and validated against `TradeProposalV2`. That is a versioned extension of `TradeProposal` that adds:
  - `version: 2`;
  - `orderType`;
  - `limitPrice`;
  - `timeInForce`;
  - `correlationId`.
    The original `TradeProposal` and `RiskDecision` types are unchanged, so M00–M02 consumers are unaffected.
- **Snapshot.** The caller supplies five elements, each with its own observation instant:
  - the account;
  - positions;
  - open orders;
  - latest market data;
  - the market clock.
    The service then adds the evaluation instant, the execution mode, and the durable risk state read from the decision store: armed flag, peak equity, kill-switch latch and recent approvals. Caller-supplied values for those added fields are discarded.

### Outcome

- The result is `APPROVED` only if every rule passes. Otherwise it is `REJECTED`, and the result carries every violated rule from the closed `RiskReasonCode` enumeration, in a stable order.
- **Structural failures** stop evaluation and reject with all structural codes found:
  - missing or invalid input;
  - out-of-bounds arithmetic;
  - an unsupported currency;
  - a tampered policy.
- **Non-structural shape violations** are reported alongside the business rules:
  - an instrument outside the allow-list;
  - an unsupported asset class;
  - an order type or time in force other than `LIMIT`/`DAY`;
  - a fractional quantity.
- An internal exception becomes `EVALUATION_ERROR`.

### Determinism and attribution

- The snapshot is canonicalized for the record and its SHA-256 digest. Object keys are sorted, and positions, open orders and approvals are sorted, so permuted input yields a byte-identical decision.
- The configuration hash is the SHA-256 of the canonical policy, including the fixed owner selections.

### Rules

The rules are the owner-confirmed M04 baseline with the owner's limits (authorization §3.3–§3.4).

- **Instrument and side.** Allowed only:
  - symbols on the allow-list;
  - `EQUITY` or `ETF` asset classes;
  - `LIMIT`/`DAY` orders;
  - whole shares.
    A sell must be ≤ held long shares minus open sell quantity.
- **Cash-only.** Worst-case cost = ⌈limit × quantity⌉ + ⌈slippage⌉ + fee. It must be ≤ ⌊cash⌋ − open-buy reservations − ⌈reserve⌉. `buyingPower` is never read.
- **Account guard.** Refuse if the account is not `ACTIVE`, is blocked, has negative cash, or holds any short position.
- **Exposure.**
  - The position value after fill is valued at the proposal limit price and includes held shares and open buys for the symbol. It must be ≤ the maximum position % of equity.
  - Distinct positions after fill, counting held positions, open buys and the new symbol, must be ≤ the maximum.
- **Losses.**
  - Daily halt: refuse buys when equity has fallen by the limit or more from `lastEquity`, which comes from the account endpoint.
  - Drawdown: latch the kill switch when equity has fallen by the threshold or more from peak.
  - Under either halt, sells of held shares stay allowed (owner selection (g)).
  - The peak starts at the first fresh equity after arming and only rises.
  - Effects (new peak, latch) are produced only when the component is armed and account data is fresh.
- **Operations.**
  - Paper mode only.
  - Regular hours only: refuse unless `isOpen` and the evaluation instant is before `nextClose`.
  - Staleness: an input more than its window old (account, positions and open orders share the account window) is stale.
  - Future dating: an instant more than the tolerance ahead of the evaluation is invalid.
  - Rate limits: global and per-symbol caps on approvals decided strictly inside the rolling window. An approval exactly one window old is excluded.

## Consequences

`APPROVED` is not authorization to trade. M04 creates no `ExecutionRequest` and places no orders (M06). No rule or limit can be changed by proposal content. DI-08 is implemented, independently reviewed and owner-accepted; it counts as satisfied once M02 is approved and M04 merges. DI-07 provenance is only partly in place: the decision record carries strategy, initiating event, correlation and proposal, but the chain from monitoring through a strategy belongs to M05/M06.
