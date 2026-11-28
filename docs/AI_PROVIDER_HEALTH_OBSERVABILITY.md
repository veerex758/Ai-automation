# AI provider health diagnostics

The workspace Operations area exposes a provider health dashboard at
`/dashboard/operations/providers`. The API requires an authenticated user with
`operations.manage` permission for the current workspace.

## Metrics

- Success rate: successful provider HTTP/output attempts divided by all observed attempts.
- 429 and 503 frequency: HTTP 429/503 attempts divided by all provider attempts.
- Average latency: per-HTTP-attempt duration, including failed attempts.
- Fallback frequency: provider attempts explicitly flagged as fallback model/provider calls.
- Schema failure rate: invalid structured outputs divided by structured attempts marked schema-evaluated.
- Token usage: provider-reported input and output tokens; missing metadata is recorded as zero, not estimated.
- Credit rollback rate: released workflow-generation reservations divided by all finalized generation reservations (consumed plus released).

Workflow-generation quota is reserved first and consumed only after graph validation. A failed generation releases its hold; that is not a refund of an already-consumed credit. Agent-run credits are consumed at run start and are reported as charged even if the provider later fails.

## Privacy and storage

Only hourly workspace aggregates are stored, with a 90-day cleanup window. The event RPC accepts an exact allowlist of aggregate fields. Prompts, raw outputs, API keys, provider credentials, lead/contact fields, user IDs, request IDs and URLs are not accepted or stored. The aggregate table has RLS enabled and no direct role grants; RPC execution is restricted to service_role. The dashboard API separately checks workspace permission before using the server-side admin client.

Telemetry writes are best-effort. Workflow-generation metric writes are flushed before the request completes, and failures are swallowed; agent metric writes are awaited through a similarly non-throwing helper. Metrics never change provider execution, retry/fallback decisions or credit settlement.
