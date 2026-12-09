# Rexnora AI Gateway — implementation and operations guide

Last reconciled against `integration/saas-core-stage3-realestate-20261123`.

## 1. Provider support

The server-side registry currently includes three adapters:

| Provider | Adapter | Default model | Configuration |
|---|---|---|---|
| Gemini | Google Gemini adapter | `gemini-3.8-flash` | `GEMINI_API_KEY` |
| Groq | OpenAI-compatible Chat Completions adapter | `openai/gpt-oss-120b` | `GROQ_API_KEY` |
| Cloudflare Workers AI | Workers AI OpenAI-compatible Chat Completions adapter | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` |

Cloudflare is an implemented provider, not a placeholder. Its adapter uses the account-scoped Workers AI endpoint:

`https://api.cloudflare.com/client/v4/accounts/<account-id>/ai/v1/chat/completions`

The account ID must be 32 hexadecimal characters. The token is sent as a server-side bearer credential. The adapter supports text, structured JSON output (validated by Rexnora), and tool-call parsing. Returned tool calls are data only; the gateway does not execute tools.

The default primary is Gemini. `AI_PRIMARY_PROVIDER` can select `gemini`, `groq`, or `cloudflare`; `AI_FAILOVER_ORDER` controls alternates. An adapter is eligible only when configured and capable of the requested task. Provider keys and routing variables must never use a `NEXT_PUBLIC_*` prefix.

## 2. Retry, failover, and circuit safety

- 429 responses respect `Retry-After`; the gateway permits one bounded same-provider retry when the remaining deadline allows it.
- Transient overload, server, timeout, and network errors use bounded retries/backoff and can move to another eligible provider.
- Invalid request configuration, provider safety refusals, cancellation, and exhausted deadlines are terminal. An unsafe workflow result can be sent to another provider only through the same downstream workflow validation path; no unvalidated result is accepted.
- Malformed structured output is not replayed unchanged against the same provider. The workflow generator has one separately bounded input-repair pass for already-registered operations.
- The logical operation has hard attempt ceilings: eight provider calls total and four per provider across all gateway invocations, including schema repair.
- Production circuit state is shared through Supabase. Admission, cooldown and half-open probe leases are coordinated; failure to read/write shared circuit state fails closed instead of bypassing the circuit with local instance state.
- A half-open recovery probe gets one real provider call, without a retry burst or same-provider model fallback.

The gateway records the actual provider/model, status, latency, fallback state and token counters through an allowlisted observer. Prompts, generated content, customer leads, credentials and raw provider payloads are not part of provider-health telemetry.

## 3. Customer-credit invariant

Workflow generation uses one idempotent logical operation:

1. The endpoint validates the request and obtains a stable operation UUID from `Idempotency-Key` (or creates one).
2. It fingerprints the request and calls `reserve_ai_generation_usage` once, before provider work. Reusing an operation key with different request input is rejected.
3. Gemini, Groq, Cloudflare, same-provider retries and the one controlled schema-repair pass all share that operation ID and the same reservation.
4. Provider token/cost usage is collected per provider/model for observability. It is not a second customer-credit debit.
5. After the complete registry graph and operation inputs validate, the endpoint calls `consume_ai_generation_usage` once to settle the reservation.
6. Any failure before settlement releases the reservation. Ambiguous settlement responses are resolved against the same operation reservation; callers are told to retry with the same idempotency key, never to start a second operation.

The database migration and tests enforce one reservation and one final customer usage event for Gemini-to-Groq fallback. Provider usage telemetry is stored separately from customer usage. A passing contract or database test is not a substitute for observing a live request with real provider credentials.

## 4. Phase 4 — quality-aware model selection

Phase 4 is implemented in the current staging tree:

- The benchmark catalogue contains 20 deterministic, gradable cases per supported task, with task-specific grading and dataset fingerprints.
- The runner evaluates one provider/model/task at a time, then runs controlled transient-failure recovery probes.
- Qualification is bound to provider, model, task, benchmark version and exact dataset SHA-256. Qualifications expire after 30 days and are rechecked against current hard thresholds before routing.
- The qualification policy considers task accuracy, schema validity, graph correctness, tool-call accuracy where applicable, p95 latency, cost per successful operation and recovery rate.
- Only qualified model/task candidates participate in quality-ranked routing. The configured primary is retained as the limited compatibility route when no qualifications are available and strict primary qualification is disabled. Set `AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION=true` to require a current qualification for the configured primary.
- If the quality store is unavailable, strict qualification mode does not route a request. Compatibility mode retains only the configured primary without unqualified fallback models.

A benchmark run does not automatically prove a provider is production-ready. Use accurate server-side provider pricing in `AI_QUALITY_PRICING_JSON` when the provider response does not report cost. Missing cost coverage intentionally prevents a model from passing the cost qualification threshold.

## 5. Benchmarking without a local CLI

The repository includes `.github/workflows/ai-quality-benchmark.yml`, a manual-only GitHub Actions workflow. It runs on a GitHub-hosted runner, not on the developer phone. Select one provider and one task, optionally override the model, and choose whether to persist the resulting qualification.

- The default is a dry-run: it reports metrics but does not write a qualification.
- Persistence requires the staging Supabase URL and service-role secret, plus the selected provider's secret.
- The workflow is restricted to the configured staging ref and does not run on every push or pull request.
- Benchmark inference uses provider tokens and may incur provider charges. Run only the provider/task combinations you intend to qualify.

**GitHub limitation:** GitHub only exposes the `Run workflow` button when a `workflow_dispatch` workflow file exists on the repository's default branch. This change is staged on the integration branch; making the button available from the Actions tab requires a separate, deliberate addition to the default branch. Do not promote the workflow to `main` as part of this staging-only change.

## 6. Provider health

The workspace Operations area contains **AI provider health** at `/dashboard/operations/providers`. It reads aggregate hourly metrics only and requires the workspace `operations.manage` permission. It reports success rate, 429/503 frequency, average latency, fallback frequency, schema failure rate, token counts, model breakdown, generation credits charged and reservations released.

The health dashboard is observational; it does not allow arbitrary provider selection, expose provider secrets, or trigger external workflow execution. Empty metrics mean no instrumented calls have been recorded in the selected time window—not that a provider is healthy.


### Workflow-run AI actions

The generic `ai.generate_text` workflow node uses the same workspace gateway and provider routing, but its worker execution currently supports **BYOK billing only**. Workflow-run AI calls fail closed when the workspace is in Rexnora-credit mode because the authenticated-user reservation/settlement RPCs are not a worker-safe billing lifecycle. Do not remove this guard until worker-scoped reservation, settlement, retry and release accounting is implemented and verified.

## 7. Verification boundaries

The staging code includes adapter, router, failover, circuit, provider-health, quality-routing, benchmark, idempotency and credit-reservation tests. The required integration sequence remains:

1. Exact-head GitHub Actions: tests, lint, type-check and production build.
2. Exact-head migration replay and pgTAP tests.
3. Exact-head database service integration.
4. Provider benchmark runs for each intended provider/task using real server-side credentials; persist only qualifications that pass.
5. A controlled staging request confirming actual Gemini-to-Groq or Cloudflare failover, one operation ID, one reservation, and one final customer-credit settlement.
6. Confirm provider-health aggregates show the attempts without recording prompts, credentials or lead data.

Source code and mocked adapter tests establish the implementation contract. They do not establish live provider credentials, external network success, benchmark eligibility, customer acceptance or production readiness. Keep live workflow execution and production changes separately gated.


## 8. Workspace provider controls

The Operations → AI provider health page also provides **Provider configuration** for users with the workspace `operations.manage` permission.

- Gemini, Groq and Cloudflare Workers AI are displayed independently with configured/unconfigured status, model, server-side missing-configuration names, circuit state and workflow-generation benchmark qualification.
- The workspace primary provider and the order of the two alternate providers are stored in `workspace_ai_provider_settings`. The default remains Gemini with Groq and Cloudflare as the configured alternates.
- Automatic fallback can be disabled per workspace. When disabled, workflow generation routes only to the selected primary provider and skips both alternate providers and same-provider backup models.
- When enabled, transient failure failover is still subject to server credentials, provider task capability, shared circuit health, attempt limits, and Phase 4 benchmark qualification. An unqualified alternate is not made eligible merely because it was selected in the UI.
- The `Test connection` action sends a tiny text request directly to one selected provider with an 8-second timeout. It does not reserve or consume Rexnora customer credits. The selected provider may still bill its own API request. Tests return only a safe status, model, duration and normalized failure reason; they do not return credentials, prompts, or provider response bodies.
- Primary selection is rejected when its server credentials are missing or invalid. When strict primary qualification is enabled, a current workflow-generation qualification is also required.
- Provider settings are workspace-scoped and stored server-side. Provider secrets remain deployment environment variables; they are never stored in the workspace settings row or returned to the browser.

**Scope boundary:** these controls govern the AI gateway used by workflow generation. Agent creation and agent runs remain Gemini-only in the current read-only agent implementation and are not changed by the workflow provider selector. Changing the selector does not imply that agent routes, benchmark tasks other than workflow generation, or unrelated integrations have switched providers.

### Operator interpretation

`Configured` means the required environment variables are present and syntactically valid; it does not prove that the provider accepts them. `Connection successful` is a live, minimal API request. `Circuit open` indicates the shared runtime breaker is excluding the provider until the displayed cooldown; `half_open` means only a leased recovery probe may pass. `Fallback qualified` means the exact configured model passed a fresh workflow-generation benchmark against the current dataset. These are intentionally separate signals.
