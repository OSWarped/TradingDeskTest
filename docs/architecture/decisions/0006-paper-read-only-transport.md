# ADR 0006 — Paper and read-only endpoints

Alpaca requests are constructed by operation from fixed HTTPS origins. Brokerage targets the paper hostname and stock data targets the data hostname. All requests use GET and manual redirects. The transport rejects redirect responses, and no routing option accepts an arbitrary destination or HTTP method. These restrictions apply even when the supplied paper key can mutate account state outside this application.
