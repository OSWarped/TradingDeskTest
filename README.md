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

## M02.5 browser command center (owner approved)

The isolated `feature/m02-5-command-center` branch adds a React/Vite browser application built only on the approved M01 baseline. It provides a fictional demonstration command center and locally persisted sandbox drafts; it does not integrate the unapproved M02 monitoring implementation.

```powershell
npm.cmd install
npm.cmd run dev:web
```

Open `http://127.0.0.1:5173`. Use **Investment Objectives** to save an objective draft and **Strategy Workshop** to create versioned strategy configurations. Browser state is validated and stored under the versioned `tradingdesk.sandbox.v1` local-storage key. It is not an authoritative financial system of record and must never contain credentials or operational financial data.

- `npm.cmd run test:web` runs browser component and persistence tests.
- `npm.cmd run build:web` creates the static production bundle in `dist-web/`.
- `npm.cmd run check` runs formatting, linting, strict types, all server and browser tests, and both builds.

Data modes are visibly separated: `DEMONSTRATION` is fixed fictional content, `SANDBOX` is owner-created local configuration, `OPERATIONAL_READ_ONLY` is a typed future integration contract, and unavailable capabilities fail closed. No brokerage mutation, agent execution, authoritative backtest, strategy promotion, risk authorization, or live-trading control exists.

See [M02.5 Command Center](docs/milestones/M02-5-COMMAND-CENTER.md) for architecture, routes, dependency choices, security boundaries, and integration requirements.

For the loopback read-only operational API, run `npm.cmd run api` alongside Vite and select **Show operational**. See the [M02.5B operational API record](docs/milestones/M02-5B-OPERATIONAL-API.md) for endpoint limits, development commands, and owner-run verification.

The owner approved the frontend feature-branch baseline on 2026-12-03. The [review and approval record](docs/milestones/M02-5AB-REMEDIATION.md) documents the verified scope and remaining limitations.

The owner separately approved M02.5D on 2026-12-03 for the `feature/m02-5d-operational-experience` baseline, tagged `m02-5d-approved`. It adds the interactive operational chart, local watchlist, and sandbox research-draft workflow. The [M02.5D review and approval record](docs/milestones/M02-5D-OPERATIONAL-EXPERIENCE.md) documents FE-07 and FE-08, the final quality gates, and the feature-branch scope.
