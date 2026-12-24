# Architecture

## Structure and dependency direction

TradingDeskTest is a modular monolith with provider-independent core contracts. `main` loads configuration and invokes the composition root; `app` owns process lifecycle and use-case composition; `core` owns domain vocabulary, events, and errors; future `modules` own bounded capabilities; `infrastructure` adapts external systems. Dependencies point inward. Provider adapters implement interfaces owned by application/core-facing boundaries and are wired only at the composition root.

```mermaid
flowchart LR
  Main[Process entry point] --> App[Application / composition root]
  App --> Modules[Capability modules]
  App --> Core[Core contracts and domain]
  Modules --> Core
  Infra[Infrastructure adapters] --> Core
  App --> Infra
```

Module boundaries are market data (normalized observations), strategies (proposal policy), risk (deterministic authorization), and M06 execution (authorized paper orders and reconciliation). M06 adds a pure execution authorizer under `core`, paper-only provider and SQLite adapters under `infrastructure`, and cycle/control orchestration under `app`; dependencies continue to point inward. Agents, broader portfolio modules and reporting remain future work.

M06 execution is a separate authority boundary: proposal → durably recorded M04 decision → verified `ExecutionRequest` → persisted `SUBMITTING` state → fixed-host paper submission. Reconciliation precedes every cycle and uncertain submissions resolve by client order id without blind POST retries. See [ADR 0018](decisions/0018-paper-execution-authorization.md) and [ADR 0019](decisions/0019-execution-store-reconciliation.md). Share targets are fixed when issued, and each cycle applies the drawdown rule to the account ([ADR 0020](decisions/0020-fixed-targets-and-drawdown-observation.md)). M07 scorekeeping copies the trading records into its own store and never opens the trading databases ([ADR 0021](decisions/0021-scorekeeping.md)).

## Lifecycle and events

The host is single-use. Concurrent starts share startup. A stop in `CREATED` rejects and leaves the host available for startup. A stop in `STARTING` waits for the current initializer, skips remaining initialization and heartbeat creation, then proceeds to cleanup. Startup resolves when its work yields to a pending stop. If initialization fails, startup and any pending stop reject after rollback and the host remains `FAILED`. Once shutdown is requested, new starts reject. Repeated stops share the result of the original stop, including failures.

Initialization runs in registration order. A rejecting initializer owns cleanup of its partial acquisitions. The host attempts every successfully initialized disposer once in reverse order. Shutdown aggregates disposal failures and enters `FAILED`. Startup rollback retains the initialization error as the aggregate cause when cleanup also fails.

The process adapter installs signal handlers before startup. The first signal starts a referenced watchdog, and subsequent signals during shutdown share that attempt. Graceful completion clears the watchdog. Expiration forces exit with code 1 without waiting for cleanup or log flushing. The watchdog requires a responsive JavaScript event loop. Native Debian/systemd signal delivery still requires verification before unattended deployment.

Future modules will publish immutable, versioned application events through an in-process bus. Handlers should be isolated and idempotent. Durable delivery, replay, ordering, and an outbox are planned only with persistence requirements; the current `ApplicationEvent` is a contract, not a bus.

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> STARTING
  STARTING --> RUNNING
  STARTING --> FAILED
  RUNNING --> STOPPING
  STARTING --> STOPPING
  STOPPING --> STOPPED
  STOPPING --> FAILED
```

## Trading authorization boundary

```mermaid
flowchart LR
  Input[Untrusted data / AI output] --> Proposal[Trade proposal]
  Proposal --> Risk[Deterministic risk evaluation]
  Risk -->|approved + decision record| Request[Authorized execution request]
  Risk -->|rejected / unavailable| Closed[Fail closed]
  Request --> Paper[Paper execution adapter]
```

A proposal can express intent but cannot execute. Future risk logic must independently issue an attributable decision record before a distinct paper-only request can exist. AI instructions cannot alter or bypass controls. No evaluator, executor, or external adapter exists in Milestone 00.

## Data, money, and time

Event IDs identify individual application and market data events. Correlation IDs group related activity. A proposal points to its initiating event using an event ID.

Configuration errors identify fields without echoing inputs. Logging retains fixed operation messages, coarse error categories, aggregate failure counts, and approved metadata. The error serializer omits messages, stacks, causes, and aggregate members. Named credential-field redaction is a secondary safeguard. Pass only approved fields to the logger.

Runtime inputs are schema-validated. Timestamps are UTC ISO-8601 strings at boundaries; future constructors will validate and normalize them. Monetary values will use integer minor units where currency precision is fixed and an arbitrary-precision decimal library with explicit scale/rounding for prices and quantities. Storage will use lossless integer/text decimal representations—never IEEE-754 arithmetic. The exact instrument precision model is deferred until provider requirements are known.

Future persistence will begin with repository interfaces and transactional SQLite adapters, including migrations, audit records, decision provenance, idempotency keys, and recovery checkpoints. PostgreSQL adapters may follow without changing domain contracts.

## Orchestration and deployment

Future orchestration coordinates bounded agent tasks, validates structured output, applies timeouts/budgets, preserves correlation and provenance, and hands proposals to deterministic risk controls. It does not authorize trades.

The compiled ESM process targets Windows development and a headless Debian 13 service. Configuration comes from environment variables; logs are JSON to standard output. Future systemd integration should use `SIGTERM`, restart policy, least privilege, and external secret management. Container and production automation are out of scope.

## Implemented versus planned

Milestone 01 introduces provider-neutral brokerage and market-data readers, composed with Alpaca adapters behind an optional configuration boundary. The host owns the reader lifetime. Shutdown aborts in-flight fetches and retry delays. Adapter initialization performs no I/O, and reads are invoked by the separate connectivity diagnostic or an application consumer. Provider wire types stay in the infrastructure layer.

Alpaca transport uses fixed paper and data origins, GET-only routing, explicit IEX feed selection, and validated response projections. Monetary values are strings, with numeric JSON tokens captured before any rounded number representation can reach the domain. See the [Milestone 01 record](../milestones/M01-PROVIDER-CONNECTIVITY.md).

Each historical page is validated as a unit. Prices must be positive and form a consistent OHLC range, volume must be positive, and observation timestamps must increase strictly within the inclusive request interval. Pagination consumers are responsible for continuity and duplicate detection across pages.

Milestone 02 composes a provider-neutral stream with a bounded market monitor and a SQLite store. The adapter validates whole frames before admission. The monitor processes bounded batches and publishes health summaries. The store commits observations, immutable ingest-time eligibility, latest state, and condition transitions together. Gap pruning cannot remove retained observation eligibility. A gap disarms continuity-dependent conditions until an eligible trade from the current ready session establishes a strict baseline. Known local loss is summarized separately from unknown external loss. [M02 recovery and loss policy](../milestones/M02-REMEDIATION.md)

Milestone 04, which the owner accepted (effective with M02 approval on 2026-12-13), adds a pure, deterministic, fail-closed risk evaluator over lossless `bigint` decimals. It records every decision in a separate rollback-journal SQLite database and returns an approval only after the record commits. An approval is not an execution request, and M04 places no orders. See [ADR 0014](decisions/0014-lossless-money.md), [ADR 0015](decisions/0015-risk-evaluation.md), [ADR 0016](decisions/0016-risk-decision-store.md) and the [Milestone 04 record](../milestones/M04-RISK-MANAGEMENT.md).

Milestone 05, which the owner accepted on 2026-12-14, adds a daily-bar backtesting engine in `src/core/backtest` with pure strategies in `src/core/strategies`. Every simulated proposal passes through the same pure M04 `evaluateRisk`, with simulated, self-consistent inputs and in-memory risk state; the decision store is not used. Datasets and results are hashed, owner-located files; a run is a pure function of its manifest and yields byte-identical results. File I/O lives in `src/infrastructure/backtest`, and the owner-invoked `backtest:fetch` and `backtest:run` commands are composed in `src/app`. See [ADR 0017](decisions/0017-backtesting-engine.md) and the [Milestone 05 record](../milestones/M05-BACKTESTING.md).

Milestone 10 P1 adds a pure universe rule in `src/core/universe` and the `S-MOM` momentum strategy in `src/core/strategies`. A read-only asset reader and a batch daily-bar reader sit in `src/infrastructure/alpaca`, and the owner-invoked `universe:build` command is composed in `src/app`. The asset listing is the only new provider endpoint. It is fixed to active NYSE and NASDAQ US equities on the paper host, with its own bounded body cap. See [ADR 0022](decisions/0022-universe-and-momentum.md) and the [Milestone 10 record](../milestones/M10-MULTI-STOCK.md).

AI orchestration, live strategy execution, accounting, dashboards, and deployment automation remain planned.
