# ADR 0002: TypeScript and Node.js

- Status: Accepted
- Date: 2026-12-03

## Decision

Use strict TypeScript, Node.js ESM, npm, Vitest, ESLint, Prettier, Zod, and Pino. Support Node.js 24 LTS (`^24.0.0`), verified on 24.14.0. The pinned ESLint and Vitest packages both accept Node.js 24. Review dependency engine requirements before expanding the supported range.

## Rationale and consequences

The stack offers portable async I/O, strong tooling, runtime validation, and shared types for a future React surface. Runtime schemas remain necessary because TypeScript types disappear at boundaries.
