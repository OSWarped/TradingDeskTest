# ADR 0021: scorekeeping from a separate, copied record

- Status: Accepted (owner acceptance of M07 Part 1A 2026-12-24 at `0dae510`)
- Date: 2026-12-17

## Context

M07 Part 1A must say whether the paper account is doing better than SPY, without affecting trading. The M04 and M06 stores never wait for a lock, so even a program that only reads them could make a trade cycle fail partway through. Alpaca's live equity also keeps moving after the close.

## Decision

**Separate store.** Scorekeeping has its own SQLite database with rollback journal and `synchronous=FULL`. Trials, daily values, copied activity, status and ideas are append-only, enforced by triggers. Only an order's submission state may change.

**Copy, never open.** The trading and risk databases are copied as plain files, and SQLite opens only the temporary copy. A copy is refused if a rollback journal exists, the file changes, or two reads differ. The command also refuses while the trade cycle lock is held, or if anything was written while it read the account.

**Daily value.** The value for a session is `last_equity`, read while the market is open on the next session. The session is the latest completed SPY daily bar. Recording is refused if any weekday without a bar is not an NYSE holiday (a fixed rule set plus listed special closures), so late data is retried instead of misdating a value. If later prices show that a value was saved against the wrong session, the trial is marked broken.

**Checks.**

- Cash, with every recorded fill undone, must stay the same to within $1. This also works across missed days.
- Holdings must equal the recorded fills, with nothing else in the account.
- `last_equity` must equal cash plus shares at that session's close, within $1 plus 0.1% of the shares' value, and must be no closer to the value at the previous session's close when the two closes' expected values differ by more than that tolerance. If not, nothing is saved.
- While an order's final state is unknown, the value is saved as unchecked. It is not confirmed later, and no verdict is given while the latest counted value is unchecked.
- The checks use the measurement store's full copy of the trading history, so retention pruning in the trading store does not affect them.
- The settings must match the strategy and target key of the latest completed trade cycle.

**Benchmark.** Each record stores the whole SPY series since the trial started, from one request, both as traded and adjusted for dividends. A one-day difference above 10% between the two is treated as a split. The report uses the latest series, so a report depends only on stored records.

**Verdict.** None before 60 sessions, for a broken trial, or while the latest counted value is unchecked. Alpaca may not credit dividends to paper accounts, so SPY is shown with and without them. If the answer depends on that choice, the report says so.

## Consequences

- A dividend or interest credited to the paper account looks like a deposit and breaks the trial. If Alpaca does credit them, this rule needs an owner decision.
- A day without a record cannot be filled in later, because `last_equity` only describes the previous session.
- A deposit, an account reset or a manual trade ends the usefulness of a trial. A new one must be started.
- Storage grows with the square of trial length, because each record holds the full SPY series. That is a few megabytes a year.
- The checks assume one traded symbol, SPY. Stage 2 must extend them.
- The holiday rules must be kept current: an unscheduled closure not in the list makes recording refuse for one day.
- Stored records are validated before saving and on read; the measurement database and reports must be outside the repository and, from a git worktree, outside its main checkout.
