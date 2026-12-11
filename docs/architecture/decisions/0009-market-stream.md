# ADR 0009 — Market data WebSocket

Use the fixed Alpaca IEX endpoint and a narrowly scoped `ws` client. Native Node.js WebSocket is browser-compatible and does not document the same redirect, receive-limit, or immediate termination controls. The production socket disables redirects and compression, caps incoming message size, and only sends authentication, explicit quotes and trades subscriptions, and control frames.
