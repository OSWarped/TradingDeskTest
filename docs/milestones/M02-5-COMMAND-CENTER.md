# M02.5 — Investment Intelligence Command Center

Status: **OWNER_APPROVED** on 2026-12-03. This document describes the original M02.5A foundation. See the [combined review and approval record](M02-5AB-REMEDIATION.md) for the approved M02.5A/B baseline.

## Scope and architecture

This implementation was branched from approved M01 commit `08b795ccd9e99b98d3e920c92ed9ea319a8014bf`. It intentionally has no dependency on the unapproved M02 working tree. The existing Node modular monolith remains unchanged; the browser composition lives in `src/web`, while `contracts.ts` defines runtime-validated, provider-neutral sandbox and future read-only integration boundaries.

The browser is never authoritative for money, monitoring, risk, research, or execution. Decimal financial fields cross browser boundaries as validated strings. Local storage uses a versioned schema and fails closed to an empty sandbox after malformed or incompatible input. Demonstration, sandbox, operational-read-only, and unavailable data are never silently substituted for one another.

## Routes and behavior

The persistent, responsive shell includes all requested navigation. Implemented interactive routes are Command Center, Investment Objectives, Research Missions, AI Agents, Strategy Proposals, Strategy Workshop, Strategy Arena, Learning Center, Performance Campaign, and Achievements. Remaining operational routes render an explicit unavailable state.

Objectives can be edited and persisted without changing their immutable baseline reference or authorizing research. Proposal decisions are sandbox-only. Strategy drafts validate a 100% allocation, create local versions, and export JSON. Arena replay and agent workflow results are fixed fictional demonstrations. Editing configurations never generates performance results.

## Technology decisions

- React 19 and React Router provide a small component and routing foundation.
- Vite produces a static browser bundle without changing the backend runtime.
- Zod reuses the repository's boundary-validation standard.
- Lucide provides accessible, consistent interface icons.
- CSS and inline SVG provide the design and one fixed chart, avoiding an unnecessary visualization dependency.
- Testing Library with Vitest/JSDOM covers routing, provenance, objective persistence, malformed persistence, and exact decimal strings.

Dependencies are pinned in `package.json` and `package-lock.json`. The frontend adds no backend API, authentication, database, external provider, AI, or execution integration.

## Security and financial limitations

No credentials, provider endpoints, database access, shell access, authenticated API, brokerage mutation, risk decision, or strategy execution is exposed to the browser. Local data is user-device state, not encrypted and not suitable for secrets or operational financial information. The demonstration numbers are fictional and not forecasts. A proposal, feedback record, or sandbox acceptance is not deployment authorization.

## Future integration

After formal M02 approval, a backend adapter may implement the `CommandCenterGateway` using validated, loopback-only REST snapshots and bounded SSE updates. It must preserve exact decimals, timestamp precision, freshness/gap state, and independent quote/trade confidence. Authentication and authorization are prerequisites before any exposure beyond local development. Future agent, risk, backtest, and learning milestones must remain server-authoritative and independently gated.

## Known limitations

This foundation does not implement strategy import, mission persistence, full owner-feedback persistence, authoritative charts, real operational snapshots, or backend-driven loading/stale/error states. The visual shell supplies unavailable states and coherent interactions but broader automated coverage and browser accessibility auditing remain future review work.
