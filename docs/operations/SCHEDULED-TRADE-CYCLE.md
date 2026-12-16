# Scheduled paper trade cycle (M06 SCHED E2)

The owner amended the M06 authorization on 2026-12-15 (Amendment 01) from SCHED `E1` to `E2`. Under E2 the owner may create a Windows Task Scheduler task that runs the M06 paper trade cycle on weekdays. **The owner creates, changes and removes this task by hand. No agent creates, enables or runs it.**

The task only starts the same command the owner runs by hand. Every M06 guard still applies: the cycle refuses closed days (market holidays included), runs before the open delay or after the close guard, a second cycle on the same day, a stopped or degraded state, foreign orders and reconciliation uncertainty. Paper trading only.

## Before you start

- The repository folder the task uses must stay on `main` with a clean working tree. The task runs whatever is checked out there.
- The `trade:*` scripts do not load `.env`. The task below passes your existing `.env` to Node with `--env-file`, so that file must contain every variable listed in the README's paper trading section. If it is missing, Node exits with an error and no cycle runs.
- Create a log folder outside the repository, for example next to your execution database. The log holds cycle results and must never be committed.
- Run the cycle once by hand with the same command (see "Test it") before enabling the schedule.

## Timing

M06 uses `TRADE_OPEN_DELAY_MINUTES=15` and `TRADE_CLOSE_GUARD_MINUTES=60`, so the window is 9:45 am to 3:00 pm New York time on a regular session. Schedule the task at **9:50 am New York time**, converted to your local time zone (8:50 am in US Central). Windows follows daylight saving time, and US zones change together, so the local time does not need adjusting.

## Create the task

Open PowerShell as yourself (not as administrator). Replace the two placeholders and the start time, then run:

```powershell
$repo = '<repository folder>'
$log  = '<log folder>\trade-cycle.log'

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -WorkingDirectory $repo `
  -Argument "/c node --env-file=.env --import tsx src/trade-cycle.ts >> `"$log`" 2>&1"
$trigger = New-ScheduledTaskTrigger -Weekly `
  -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At 8:50am
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 30) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive

Register-ScheduledTask -TaskName 'TradingDesk paper trade cycle' `
  -Action $action -Trigger $trigger -Settings $settings -Principal $principal
```

What these settings mean:

- **Runs only while you are logged on.** No Windows password is stored. If you are logged off or the computer is asleep, that day's cycle does not run.
- **Missed starts are not run later.** If the computer was off at the start time, nothing runs that day. Run it by hand if you want, while the window is open.
- **One instance at a time**, stopped after 30 minutes. The cycle normally finishes in seconds.

## Test it

Run the same command by hand from the repository folder during the window:

```text
node --env-file=.env --import tsx src/trade-cycle.ts
```

Or start the scheduled task on demand from Task Scheduler, or with `Start-ScheduledTask -TaskName 'TradingDesk paper trade cycle'`. Each run appends one JSON result line to the log.

## Reading results

- **Exit 0 (`0x0` in Task Scheduler):** the cycle completed.
- **Kill switch:** a completed cycle that lists `DRAWDOWN_KILL_SWITCH` in `reasons` still exits 0. Buys are blocked until the owner re-arms risk; strategy exits are not. Check the log line, not only the exit code.
- **Exit 1 (`0x1`):** the cycle refused or failed. Read the last log line. A refusal because the market is closed (a holiday) or because today's cycle already completed is normal. Anything else needs a look.

## Daily duties (first 4 weeks at least)

- Check `npm.cmd run trade:status`, or the last log line, each trading day.
- **Disable the task at once** and stop trading if a cycle reports `SUBMISSION_UNCERTAIN`, `RECONCILE_MISMATCH` or `FOREIGN_ORDER`:

  ```text
  Disable-ScheduledTask -TaskName 'TradingDesk paper trade cycle'
  npm.cmd run trade:stop -- --actor <owner> --reason "<why>" --confirm
  ```

  Re-enable only after investigating.

- **If the kill switch latches, leave the task enabled** and do not run `trade:stop`, which would also block strategy exits. Buys stay blocked until you investigate and re-arm with `npm.cmd run risk:control -- arm --actor <owner> --reason "<why>" --confirm`. (Owner decision, 2026-12-16; it replaces the Amendment 01 rule to disable the task on a latched kill switch.)

## Going back to E1

Disable or delete the task. Nothing else changes:

```text
Unregister-ScheduledTask -TaskName 'TradingDesk paper trade cycle'
```
