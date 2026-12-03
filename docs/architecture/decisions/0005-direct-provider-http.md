# ADR 0005 — Direct provider HTTP

Milestone 01 uses Node.js 24 fetch and abort signals. The six read operations need only a small transport and Zod projections. This keeps wire schemas outside the core and lets tests replace the network below the endpoint policy. The operation budget covers requests, body reads, and retry delays. No SDK or dependency is required.
