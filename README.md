# TradingDeskTest

TradingDeskTest is the foundation for a future autonomous, multi-agent investment research and paper-trading platform. Milestone 00 provides only the executable application host, configuration, logging, core contracts, tests, and architecture documentation. It does not place trades or connect to any external service.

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
