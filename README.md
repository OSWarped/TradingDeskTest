# TradingDeskTest

TradingDeskTest is the foundation for a future autonomous, multi-agent investment research and paper-trading platform. The approved host starts without credentials. Milestone 01 adds optional, read-only Alpaca paper-account and IEX market data access. The owner approved Milestone 01 on 2026-12-03 following independent reverification of M01-01 and successful authenticated connectivity verification. [Milestone 01 record](docs/milestones/M01-PROVIDER-CONNECTIVITY.md)

## Safety and status

The project is **paper-trading only**. The owner approved Milestone 00 on 2026-12-03 after independent reverification. All six review findings and the event provenance concern were resolved, and all six quality gates passed with 21 tests across five files. Remaining requirements and their resolution gates are recorded in the [deferred-items register](docs/DEFERRED_ITEMS.md).

## Prerequisites and setup

- Node.js 24 LTS (`^24.0.0`, verified with 24.14.0)
- npm
- Git

```sh
npm ci
```

Copy `.env.example` to `.env` if custom values are wanted, then export/load those variables using the operating system or process supervisor. The application does not implicitly read `.env`; production configuration is supplied through the environment. Defaults are safe for local startup.

| Variable                | Purpose                                | Default           |
| ----------------------- | -------------------------------------- | ----------------- |
| `APP_NAME`              | Structured-log application name        | `TradingDeskTest` |
| `NODE_ENV`              | `development`, `test`, or `production` | `development`     |
| `LOG_LEVEL`             | Pino logging level                     | `info`            |
| `HEARTBEAT_INTERVAL_MS` | Positive heartbeat interval            | `30000`           |
| `SHUTDOWN_TIMEOUT_MS`   | Positive graceful-shutdown deadline    | `10000`           |
| `EXECUTION_MODE`        | Must be `PAPER`                        | `PAPER`           |

## Commands

- `npm run dev` — run with TypeScript watch mode.
- `npm run build` / `npm start` — compile and run production output.
- `npm test` / `npm run test:watch` — execute tests once / in watch mode.
- `npm run typecheck`, `npm run lint` — static checks.
- `npm run format`, `npm run format:check` — write/check formatting.
- `npm run check` — run formatting, lint, types, tests, and compilation.

The process emits JSON heartbeats while idle. Use `Ctrl+C` (`SIGINT`) or, on Linux, `SIGTERM` to initiate shutdown. The process cancels heartbeats, attempts resource cleanup, and forces exit with code 1 if the shutdown deadline expires. Both timers accept integer milliseconds from 1 through 2,147,483,647. Startup configuration failures identify the invalid setting and exit nonzero. Use `npm.cmd` in Windows PowerShell if execution policy blocks `npm.ps1`.

See [PROJECT_CHARTER.md](docs/PROJECT_CHARTER.md), [ARCHITECTURE.md](docs/architecture/ARCHITECTURE.md), and [ROADMAP.md](docs/ROADMAP.md).

## Verify Alpaca connectivity

1. Run `npm ci` on Node.js 24. Copy `.env.example` to the ignored `.env` file in the repository root.
2. Set `BROKERAGE_PROVIDER=ALPACA` and `MARKET_DATA_PROVIDER=ALPACA`. Enter your Alpaca **paper** key ID and secret in `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY`. Keep `EXECUTION_MODE=PAPER` and `ALPACA_DATA_FEED=iex`. `ALPACA_VERIFY_SYMBOL` defaults to `SPY`, a connectivity fixture.
3. Run `npm.cmd run verify:alpaca` on Windows or `npm run verify:alpaca` on Linux. The diagnostic loads the file using Node's native environment-file option. Existing shell variables take precedence.

The diagnostic validates the paper account payload and reports a position count, market state, quote and trade observation times, and the size of one historical sample. It exits nonzero on failure or insufficient fixture data. Observation times may predate the request. For normal compiled startup with a local environment file, use `node --env-file-if-exists=.env dist/main.js`. Startup configures the readers and the diagnostic invokes them explicitly.

See the [Milestone 01 record](docs/milestones/M01-PROVIDER-CONNECTIVITY.md) for supported endpoints, configuration bounds, and verification status.

## Continuous monitoring

Monitoring is disabled by default. To verify it locally, use Node.js 24 and `npm ci`, then configure the ignored `.env` using the paper credentials described above. Set `MARKET_DATA_PROVIDER=ALPACA`, `MARKET_STREAM_ENABLED=true`, `MARKET_STREAM_FEED=iex`, and `MARKET_STREAM_SYMBOLS=SPY` for an initial check. Keep `EXECUTION_MODE=PAPER`.

During active IEX market hours, stop any other stream using the same account and run `npm.cmd run verify:stream` on Windows or `npm run verify:stream` on Linux. The default window is 60 seconds. Success requires acknowledged subscriptions and committed quote and trade observations in an isolated temporary database. Exit code 2 means readiness was observed but the sample was inconclusive. Exit code 1 means verification failed.

For after-hours testing, run `npm.cmd run verify:stream:test` on Windows or `npm run verify:stream:test` on Linux. The diagnostic uses the existing paper key ID and secret from your environment and always subscribes to `FAKEPACA` quotes and trades on Alpaca's synthetic test stream. It ignores the operational watchlist and database path. The window defaults to 60 seconds and can be set with `STREAM_DIAGNOSTIC_WINDOW_MS` (100–300,000). Stop other streams using the same account before running it. Its report shows authentication, subscription, committed synthetic counts, and durable eligibility counts. A successful test run verifies synthetic ingestion and persistence. Use the separate IEX command during active market hours to verify actual observations.

For continuous operation, run `npm.cmd run build` and `node --env-file-if-exists=.env dist/main.js`. Stop with Ctrl+C. Run `npm.cmd run inspect:market` to read persisted counts, latest prices, and grouped ingest-time eligibility. It loads the local environment file and uses `MARKET_DB_PATH` or the monitor's default path. A path passed after `--` takes precedence. Start the monitor once to migrate an older database before inspection. The inspector opens the database read-only and may ask you to retry if the writer holds a lock. Use one writer per database on local storage. The [Milestone 02 record](docs/milestones/M02-CONTINUOUS-MONITORING.md) covers limits, gaps, restart behavior, and remaining verification.

## Risk management (Milestone 04)

Milestone 04 adds a deterministic, fail-closed risk decision component. It is implemented, independently reviewed and owner-accepted with open findings; the acceptance took effect with M02 approval on 2026-12-13. It evaluates a proposal against account, position, open-order, market-data and clock snapshots, and it records every decision before returning it. It places no orders, and an approval authorizes nothing. The normal startup does not start it. See the [Milestone 04 record](docs/milestones/M04-RISK-MANAGEMENT.md).

Every risk setting is required and has no default:

- the decision database: `RISK_DECISION_DB_PATH`, `RISK_DECISION_DB_MAX_MIB` and `RISK_DECISION_RETENTION_DAYS`;
- the symbol allow-list: `RISK_ALLOWED_SYMBOLS`;
- percentage limits: `RISK_CASH_RESERVE_PCT`, `RISK_MAX_POSITION_PCT` and `RISK_MAX_POSITIONS`, plus `RISK_DAILY_LOSS_PCT` and `RISK_DRAWDOWN_PCT`;
- rate limits: `RISK_RATE_WINDOW_SECONDS`, `RISK_RATE_GLOBAL_MAX` and `RISK_RATE_SYMBOL_MAX`;
- costs: `RISK_FEE_PER_ORDER_USD` and `RISK_SLIPPAGE_BPS`;
- staleness: `RISK_MARKET_DATA_MAX_AGE_SECONDS`, `RISK_ACCOUNT_MAX_AGE_SECONDS`, `RISK_CLOCK_MAX_AGE_SECONDS` and `RISK_FUTURE_TOLERANCE_SECONDS`.

The decision database must be outside `C:\TradingDesk\Data` and `D:\TradingDesk\Data` and must differ from `MARKET_DB_PATH`.

The component starts unarmed and refuses every proposal until the owner arms it. Arming, and clearing a latched drawdown kill switch, are owner-only actions:

```sh
npm.cmd run risk:control -- status
npm.cmd run risk:control -- arm --actor <owner> --reason "<why>" --confirm
```

## Backtesting (Milestone 05)

Milestone 05 adds reproducible daily-bar backtests. It was independently reverified through `b9c61d7` and accepted by the owner on 2026-12-14. A backtest replays historical bars, sends every simulated order through the M04 risk rules, and compares the strategy with buy-and-hold SPY and with holding cash. It places no orders. Results are hypotheses about the past, not evidence of future profitability. See the [Milestone 05 record](docs/milestones/M05-BACKTESTING.md) and [ADR 0017](docs/architecture/decisions/0017-backtesting-engine.md).

```sh
npm.cmd run backtest:fetch -- --out <dataset directory>
npm.cmd run backtest:run -- --dataset <dataset file> --policy <policy file> --strategy S-TREND --out <results directory>
```

`backtest:fetch` reads split- and dividend-adjusted daily IEX bars through the existing Alpaca market-data settings and writes a hashed dataset file. `backtest:run` needs no network or credentials. Datasets, policies and results must be local paths outside `C:\TradingDesk\Data` and `D:\TradingDesk\Data`; keep them out of the repository, which never commits them. Development runs exclude the dataset's holdout period; a holdout run needs `--holdout`.

## Stock universe and momentum backtests (Milestone 10, P1)

Milestone 10 P1 picks 50 US stocks by a fixed rule and backtests a monthly momentum strategy on them. It places no orders. It was independently reviewed and re-reviewed with no blocking findings and accepted by the owner on 2026-12-18 as working tooling; the backtested strategy lost money against buy-and-hold SPY and is not approved for paper trading (see the [P1 report](docs/milestones/M10-P1-REPORT.md)). The rule ranks active NYSE and NASDAQ common stocks by average IEX dollar volume over the 60 sessions ending 2020-10-23, after removing funds, ADRs, non-common shares, short histories and closes under $5, and keeps one share class per company. The strategy `S-MOM` holds the 10 strongest by 6-month return, skipping the latest month, at equal weight. See the [Milestone 10 record](docs/milestones/M10-MULTI-STOCK.md) and [ADR 0022](docs/architecture/decisions/0022-universe-and-momentum.md).

```sh
npm.cmd run universe:build -- --out <universe directory>
npm.cmd run backtest:fetch -- --out <dataset directory> --universe <universe file> --start 2020-07-01 --end 2026-11-30 --holdout-start 2024-12-01
npm.cmd run backtest:run -- --dataset <dataset file> --policy <policy file> --strategy S-MOM --from 2020-10-23 --out <results directory>
```

`universe:build` needs both Alpaca providers configured and loads `.env` if it exists. The list comes from today's asset list, so companies delisted since 2020 are missing; review the member names before relying on it.

## Paper trading (Milestone 06)

M06 provides one S-TREND SPY/SMA100 cycle per trading day. The owner accepted it on 2026-12-15 at `9349ec1`, and it is merged to `main`. The owner runs it by hand or, under M06 Amendment 01 (SCHED `E2`), from a Windows Task Scheduler task the owner creates from the [scheduled cycle runbook](docs/operations/SCHEDULED-TRADE-CYCLE.md). It reconciles durable execution state first, evaluates each proposal through M04, separately verifies and persists an `ExecutionRequest`, and submits an idempotent whole-share LIMIT/DAY order only to Alpaca's paper host. It is paper-only and is not evidence of profitability. SMA100 was chosen after seeing the M05 development results and the backtest holdout has been used once, so paper trading is the out-of-sample test. See the [M06 record](docs/milestones/M06-PAPER-TRADING.md), [ADR 0018](docs/architecture/decisions/0018-paper-execution-authorization.md), and [ADR 0019](docs/architecture/decisions/0019-execution-store-reconciliation.md).

The owner must supply all existing provider and risk variables plus `EXECUTION_DB_PATH`, `EXECUTION_DB_MAX_MIB`, `EXECUTION_RETENTION_DAYS`, `AUTHORIZATION_MAX_AGE_SECONDS`, `TRADE_OPEN_DELAY_MINUTES`, and `TRADE_CLOSE_GUARD_MINUTES` in the process environment. `LIMIT_BAND_BPS` defaults to `50` and `TRADE_STRATEGY_BUDGET_USD` defaults to `100000`. The `trade:*` scripts deliberately do not load `.env` files.

```sh
npm.cmd run trade:cycle
npm.cmd run trade:stop -- --actor <owner> --reason "<why>" --confirm
npm.cmd run trade:resume -- --actor <owner> --reason "<why>" --confirm
npm.cmd run trade:status
npm.cmd run trade:export -- --out <directory>
```

The cycle refuses non-`PK` credentials, stopped or degraded state, closed or guarded market times, concurrent cycles, foreign orders, unexplained SPY positions, stale decisions and reconciliation uncertainty. `trade:stop` cancels only open orders carrying the `td6-` prefix. The first paper cycle requires the owner's immediate confirmation and observation.

## Scorekeeping (Milestone 07, Part 1A)

Scorekeeping compares the paper account with holding SPY. It places no orders and never opens the trading databases. It was independently reviewed and re-reviewed with no blocking findings, the findings are fixed, M07 Amendment 01 is signed, and the owner accepted Part 1A on 2026-12-24. The real-account checks in the plan are still to do. See the [M07 plan](docs/milestones/M07-SCOREKEEPING.md) and [ADR 0021](docs/architecture/decisions/0021-scorekeeping.md).

Set `MEASUREMENT_DB_PATH` to a new `.db` file outside the repository. `measure:start` and `measure:record` also need the provider, risk and paper trading settings above. These commands load `.env` if it exists.

```sh
npm.cmd run measure:start -- --name <trial> --actor <owner> --reason "<why>" --confirm
npm.cmd run measure:record
npm.cmd run measure:report -- --out <directory>
npm.cmd run measure:idea -- --id <id> --status PROPOSED --idea "<idea>" --prediction "<prediction>"
```

Run `measure:start` once while the market is open, then `measure:record` each trading day after the trade cycle and before the close. Each record saves the previous session's closing value. Run `trade:status` first if an order was placed, so its fill is known. A missed day stays a gap. Reports contain account values, so keep them out of the repository.
