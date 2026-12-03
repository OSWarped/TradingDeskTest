# Project charter

## Objective and long-term vision

TradingDeskTest will provide a reliable experimental platform for scientifically evaluating whether AI-assisted investment strategies offer measurable advantages over suitable benchmarks. It may eventually monitor markets, orchestrate specialized agents, apply deterministic controls, execute paper trades, and report reproducible results. Profitability is a hypothesis, not an assumption or success claim.

Success means reproducible experiments, benchmark-aware measurement, attributable decisions, reliable unattended operation, recoverability, observable behavior, and enforced financial safety boundaries.

## Policy and approval

Development is paper-trading only. Live trading, real money, live brokerage endpoints, and live credentials are prohibited. The owner authorizes milestone scope and independently approves completion; implementation does not imply approval. Material scope additions require explicit owner authorization.

## Non-goals

This project does not promise profitability, financial advice, production live trading, or replacement of human governance. Milestone 00 specifically excludes external integrations, agents, strategies, financial calculations, persistence, dashboards, and deployment automation.

## Risks

Financial risks include model hallucination, flawed market data, regime change, overfitting, survivorship/look-ahead bias, unrealistic execution assumptions, and inadequate controls. Technical risks include provider outages, partial failures, concurrency errors, data corruption, secret exposure, dependency vulnerabilities, and unattended-service failure. Mitigation will require deterministic authorization, validation, auditability, durable state, recovery design, benchmark discipline, and staged owner-approved delivery.
