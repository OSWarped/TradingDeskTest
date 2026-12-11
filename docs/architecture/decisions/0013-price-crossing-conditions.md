# ADR 0013 — Deterministic price crossings

Use a configured absolute threshold and compare decimal tokens exactly. The first eligible strict side establishes the baseline. Equality preserves the previous strict side. A transition to the opposite strict side generates a durable event referencing the triggering observation. A trade gap or restart disarms the prior baseline. Recovery requires both observation and receipt after the eligibility boundary in the current ready session. Conditions are diagnostic events for future consumers.
