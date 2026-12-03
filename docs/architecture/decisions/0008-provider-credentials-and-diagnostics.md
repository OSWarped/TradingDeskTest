# ADR 0008 — Provider credentials and diagnostics

Credentials are supplied by the local environment and retained in private transport state. Credential-free startup is the default. Errors expose fixed categories and optional HTTP status. Diagnostic output contains only approved fields, and provider error bodies and transport exception chains are discarded. The owner invokes real verification locally with an ignored environment file.
