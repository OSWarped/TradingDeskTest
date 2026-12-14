# Preliminary roadmap

Milestones 00 and 01 are approved. Milestone 02 is authorized for implementation. Milestone 03 and later require owner authorization.

On 2026-12-12 the owner reordered the milestones after Milestone 02. Deterministic risk management, backtesting, paper trading and measurement now come before AI agent orchestration. Milestone IDs are unchanged; only their order changed. The owner also paused the ADR 0010 storage track after W05B-R5 Phase 1 and moved the remaining work to a new Operational Hardening milestone. Profitability remains a hypothesis, as stated in the [charter](PROJECT_CHARTER.md).

1. **Milestone 00 — Application Foundation (APPROVED 2026-12-03):** lifecycle, configuration, logging, core contracts, tests, and architecture records. See the [foundation record](milestones/M00-APPLICATION-FOUNDATION.md) and [deferred items](DEFERRED_ITEMS.md).
2. **Milestone 01 — Brokerage and Market Data Connectivity (APPROVED 2026-12-03):** read-only paper brokerage and IEX stocks and ETFs. See the [implementation record](milestones/M01-PROVIDER-CONNECTIVITY.md).
3. **Milestone 02 — Continuous Market Monitoring:** resilient ingestion and deterministic condition detection. See the [implementation record](milestones/M02-CONTINUOUS-MONITORING.md). Approval scope on the current operational storage is an open owner decision.
4. **Milestone 04 — Deterministic Risk Management:** independent, fail-closed authorization controls, including the deferred lossless-money and risk-authorization requirements. Authorized 2026-12-12 in parallel with Milestone 02. Implemented on `feature/m04-risk-management`. Independently reviewed and owner-accepted on 2026-12-12 with open findings assigned to the targeted remediation M04-R1; the acceptance takes effect, and merge is allowed, only after M02 approval. See the [implementation record](milestones/M04-RISK-MANAGEMENT.md).
5. **Milestone 05 — Strategy Development and Backtesting:** reproducible strategy experiments on historical bars, measured against benchmarks and evaluated through the same risk controls. Authorized by the owner 2026-12-13. Implemented on `feature/m05-backtesting` (stacked on M04), with the M05-R1 remediation of its independent review. Awaiting independent verification of the latest follow-up and owner acceptance. See the [implementation record](milestones/M05-BACKTESTING.md) and [ADR 0017](architecture/decisions/0017-backtesting-engine.md).
6. **Milestone 06 — Autonomous Paper Trading:** controlled end-to-end paper execution with complete decision provenance.
7. **Milestone 07 — Performance Measurement and Benchmarking:** scientific evaluation and reporting.
8. **Milestone 03 — AI Agent Orchestration:** bounded, observable agent workflows, evaluated as strategy candidates under the same risk controls and measurement.
9. **Operational Hardening:** the paused ADR 0010 storage track (W05B-R5 Phase 2, W06, W07), operational WAL adoption, the operational storage budget, and DI-01 and DI-02. Required before unattended long-running operation or strategies that depend on retained tick history.
10. **Milestone 08 — Investment Control Center:** operator management dashboard.
11. **Milestone 09 — Comparative Strategy Experiments:** isolated portfolios and comparative studies.
