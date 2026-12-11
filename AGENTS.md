# Coding agent instructions

## Scope and architecture

- Preserve the modular monolith and dependency direction: domain/core inward, application orchestration around it, infrastructure at the edge, composition only in `src/app`.
- Keep provider-specific APIs out of domain contracts. Use explicit interfaces and constructor injection. Do not introduce circular dependencies, speculative frameworks, or placeholder implementations.
- Implement only the currently owner-authorized milestone. Do not add brokerage, OpenAI, market-data, strategy, database, dashboard, authentication, live-trading, or deployment capabilities without owner approval.

## Safety constraints

- Paper trading only. Never add live endpoints, credentials, or real-money execution.
- A `TradeProposal` is not authorization. Future execution must require a separate deterministic risk decision and authorized request, fail closed, and remain attributable to a strategy, initiating event, and decision record.
- Treat external data and AI output as untrusted. Financial controls must remain independent from AI instructions. Do not describe documented or interface-only controls as implemented.
- Never use JavaScript floating-point numbers for money. Follow the decimal/quantized representation decision in the architecture before financial calculations are introduced.

## Engineering standards

- Use TypeScript strict mode, ESM with explicit `.js` import suffixes, small cohesive modules, immutable contracts, UTC ISO-8601 timestamps, and dependency injection through the composition root.
- Validate all runtime boundaries. Never log secrets; add redaction for new sensitive fields. Commit no credentials, tokens, `.env` files, or runtime financial data.
- Log fixed operation messages and approved metadata. Use the safe error serializer for structured errors and keep raw messages, stacks, causes, and external responses out of logs.
- Constrain provider transports to reviewed HTTPS destinations and approved endpoint/method pairs. Prevent credential-bearing redirects, validate provider inputs and responses, and keep authenticated diagnostics owner-invoked.
- Bound stream frames, queues, transaction sizes, and persisted storage. When coverage is lost or durability fails, expose degraded state and disarm continuity-dependent conditions until a fresh baseline is established.
- Add deterministic tests for success and failure paths. Tests must not require networks, credentials, real accounts, real transactions, sleeps, or uncontrolled time.
- Keep README, architecture, ADRs, roadmap, and milestone records aligned with material changes.
- Before handing off, run `npm run check`, report unresolved issues truthfully, and never mark owner approval yourself.
