# ADR 0011 — Observation identity and durability

Assign an internal UUID per normalized event and use the stream session UUID as its correlation ID. Deduplicate via a separate scoped hash. Trade identity includes provider, feed, symbol, tape, exchange, UTC day, and native ID. Quote identity uses the normalized timestamp, market fields, and exact wire tokens. A transaction commits each accepted observation, its latest-state update, and any condition event together.

Each observation stores its original classification, machine-readable reason, and applicable policy version. Duplicate identity does not replace provenance. Session and gap pruning can run independently of retained observations. Eligibility records the ingest decision and does not establish present freshness or complete coverage.
