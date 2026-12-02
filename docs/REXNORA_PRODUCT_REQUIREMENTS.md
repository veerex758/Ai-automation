# Rexnora product requirements — first commercial pilot

**Status:** Review-ready baseline for v1 acceptance  
**Target branch:** `integration/saas-core-stage3-realestate-20261123`  
**Baseline commit:** `da6e3c857f2c8f13834a136b72b7e81fe7d7c595`  
**Product scope:** Outcome-first Playbooks, initially for real-estate enquiry qualification

This document turns the existing readiness roadmap and Playbook architecture into an acceptance contract. It does not supersede `docs/REXNORA_99_READINESS_ROADMAP.md`; where implementation status and requirements differ, the roadmap and this document define the target, while source code and tests define what is actually implemented.

## 1. Product definition

Rexnora helps a business describe an operational outcome, turn it into a controlled Playbook, test it without external side effects, and execute only the exact version that an authorized person approves.

The core product promise is **control and proof, not autonomous action**:

- AI proposes a structured workflow draft.
- Registered operations, field schemas and deterministic rules define what the system can do.
- The user reviews the draft and its action permissions.
- Safe Preview proves the behavior without sending messages or changing customer systems.
- Activation is explicit and binds to an immutable saved version.
- The durable worker executes that version under workspace, connection, consent, approval and idempotency checks.
- Run and lead activity make the result visible.

The primary authoring experience is a **Playbook**: a business outcome, its rules, action permissions and review points. A graph is the underlying execution representation and an advanced inspection/editing view. Rexnora must not evolve into two competing builders with different workflow definitions.

## 2. Initial customer and use case

**Initial customer:** a real-estate agency that receives property enquiries and needs a reliable, auditable first response.

**Primary Playbook:** Qualify property enquiries.

**Expected flow:**

1. A new enquiry enters through the approved intake path.
2. Rexnora validates and stores the lead against the workspace's lead contract.
3. Gemini extracts qualification fields and returns a structured result: qualification status, confidence, missing information, reason and suggested response.
4. Deterministic rules route the result. Gemini output does not grant permission to send a message or perform another action.
5. Incomplete, low-confidence, unmatched or policy-restricted cases are routed for human review.
6. An optional agency notification is sent through the exact approved Resend workspace connection and only to the agency's approved recipient.
7. Every lead, decision and delivery outcome is visible in the workspace.
8. Any consent-based follow-up is handled by the separate consent-aware queue and must pass its database dispatch authorization immediately before sending.

A generated draft is never activated or executed automatically.

## 3. V1 scope

### Included

- One canonical, versioned Playbook definition backed by the existing workflow definition and registry.
- Outcome-first Playbook setup for the real-estate enquiry qualification use case.
- Gemini as the primary AI provider for the first pilot; configured fallbacks are separate provider choices and must pass their own request, output and billing checks.
- Registry-backed workflow generation using registered node and operation identifiers.
- Strict structured-output, input-schema and graph-topology validation.
- One trigger, registered actions, deterministic IF branches and explicit True/False paths.
- Safe Preview / mock testing that uses synthetic or approved test data, persists a report, and makes no external provider calls or customer-data mutations.
- Explicit review, save and activation of an exact workflow version.
- Durable execution with idempotent dispatch, immutable definition snapshots, worker leases, heartbeats, step checkpoints, bounded retry and dead-letter handling.
- Workspace-owned, encrypted, multi-account connection storage. Each authenticated action selects an exact connection ID; there is no implicit default-account substitution.
- Gemini qualification and Resend agency notification as the first live provider path.
- Human review for uncertain results and explicit action policies: `auto`, `ask_first` or `never`.
- A workspace-scoped view of lead activities, decisions and notification/follow-up status.

### Explicitly out of scope for first acceptance

- Live WhatsApp delivery.
- Google Calendar appointment creation.
- Live CRM writes or automatic CRM synchronization.
- Broad autonomous agents, agent-to-agent delegation or AI-selected permissions.
- A public integration marketplace or an attempt to make every catalog entry production-ready.
- Additional real-estate automations beyond the first enquiry-qualification outcome.
- A complete event-sourced ledger of every rule evaluation and provider attempt. The first release must show the available lead activity and delivery records honestly; a complete trace remains a later requirement.

A provider appearing in the catalog does not mean it is configured, connected, tested, approved or customer-accepted. Provider readiness must be recorded separately at each level: registered, mapped, executable, configured, connected, sandbox-tested, live-tested and customer-accepted.

### Broader real-estate template roadmap

The first commercial acceptance gate is one complete enquiry-qualification path. The broader real-estate product plan remains four built-in Playbook templates; their existence in the product catalogue or generated draft does not imply that every channel is already live-ready.

1. **Instant Speed-to-Lead and Qualification:** web-form/webhook intake, lead validation, Gemini qualification, deterministic routing, agency email notification and (after separate acceptance) consent-gated WhatsApp templates.
2. **Property Inspection and Calendar Booking:** agent availability, inspection scheduling, calendar creation, confirmation and rescheduling, with conflict checks and explicit Calendar connection/approval gates.
3. **Long-Term Buyer and Investor Drip:** scheduled email/WhatsApp nurture based on buyer intent, with recorded consent, unsubscribe handling, send windows, frequency caps, and stop-on-response or agent-takeover rules.
4. **Back-Office Automation:** approved agent tasks, lead/status updates and CRM synchronization, with exact workspace connection selection, operation approval and idempotent write behavior.

These templates are staged product scope, not a claim that all integrations are implemented or approved for live use. The first customer-facing acceptance remains the smallest end-to-end path in this document. Add WhatsApp, Calendar and CRM live actions only after their schemas, permissions, connections, provider tests, failure recovery and customer acceptance have passed the relevant roadmap gates.

## 4. Functional requirements and acceptance criteria

| ID | Requirement | Acceptance condition |
|---|---|---|
| PRD-01 | Outcome-first authoring | A user can describe the business result and configure the relevant rules and permissions without having to design a low-level node graph first. |
| PRD-02 | One canonical definition | Playbook and graph views read and write the same versioned workflow definition. No second local-only or independently generated source of truth exists. |
| PRD-03 | Safe AI generation | AI output must use registered node and operation IDs, pass the strict response schema, registered input schemas and graph checks, and return a reviewable draft only. |
| PRD-04 | No generation side effects | Generating, repairing, previewing or saving a draft does not activate it, dispatch it or call an external action provider. |
| PRD-05 | Deterministic authorization | Gemini may classify or extract data; only validated deterministic policy and separate server-side authorization gates determine whether an action can run. Missing policy is not equivalent to permission. |
| PRD-06 | Human decision path | `ask_first`, low confidence, missing required fields and unmatched rules create a durable review item. No provider call occurs until the appropriate approval is recorded. |
| PRD-07 | Exact-version activation | Activation identifies the saved workflow version reviewed by the user. A later edit creates a new version and does not mutate an active version in place. |
| PRD-08 | Side-effect-free preview | Preview uses mock/synthetic inputs, persists a report and proves that no live provider handler was called and no customer system was changed. |
| PRD-09 | Durable dispatch | The worker snapshots the exact workflow version, deduplicates by workspace/idempotency key, and records run/job status and safe step checkpoints. |
| PRD-10 | Safe recovery | Worker claims are lease-protected; cancellation and lease loss stop execution; retries are bounded and only enabled for operations with a verified idempotency/safety contract. Uncertain non-idempotent writes are not automatically replayed. |
| PRD-11 | Connection isolation | Credentials are encrypted server-side, workspace-scoped, and resolved from the exact selected connection immediately before execution. Disconnected, untested, revoked, mismatched or cross-workspace IDs fail closed. |
| PRD-12 | Resend recipient control | The initial Playbook can notify only an owner/admin-approved agency recipient using a verified sender and the selected, tested Resend connection. Lead-supplied addresses cannot override the agency recipient policy. |
| PRD-13 | Consent enforcement | Follow-up sends require valid current consent and the exact active queue lease at the database authorization point immediately before provider dispatch. Consent withdrawal before authorization blocks the send. |
| PRD-14 | Outcome visibility | A user can see the lead status, qualification result, review status and notification/follow-up outcome available from persisted activity records. Missing telemetry is shown as unknown, not successful. |
| PRD-15 | Credit integrity | In Rexnora-credit mode, reserve one logical operation, collect provider usage, validate the complete result, then consume once. Provider, schema, graph or persistence failures before settlement release the hold and charge zero customer credits. BYOK does not consume a Rexnora credit. |
| PRD-16 | Operational diagnostics | Errors preserve classification and include request/operation IDs, provider/model, HTTP status, provider request ID and bounded validation details where available. Raw secrets, access tokens and unsanitized provider bodies are not exposed. |

## 5. AI generation contract

The generator must:

- Use a single generation service and a registry-backed response contract.
- Include only registered node and operation identifiers.
- Reject unknown fields, duplicate IDs, missing or multiple triggers, invalid edge endpoints, self-loops, cycles, unreachable steps, invalid IF branches and unsupported operations.
- Validate every selected operation input against its registered schema.
- Permit at most one bounded schema-repair pass for inputs only. A repair must not alter node IDs, operation IDs, step count or graph edges.
- Treat provider HTTP failure separately from a successful provider response that fails Rexnora's parser or workflow validator.
- Never weaken the schema or remove registered capabilities just to make a provider response pass.
- Never save, activate or execute the generated plan automatically.

The existing planner envelope currently caps a plan at 30 steps and 90 edges. The graph contract requires exactly one trigger first; non-IF steps cannot branch, and an IF with downstream work must have one True and one False path.

### Credit and idempotency rule

A credit reservation is a temporary hold, not a completed charge. One logical generation, including provider fallback and the bounded schema-repair pass, uses one operation ID and one reservation. Customer credit is consumed only after the full registry plan, graph, operation inputs and rebuilt executable definition pass validation. Every failure path must release the reservation idempotently. An ambiguous settlement must return an explicit unknown state and require retry with the same idempotency key; it must not invite a second chargeable operation.

## 6. Workflow execution contract

The durable execution engine is the only path for live external actions.

- Dispatch requires an authenticated workspace member with `workflows.execute`, an active workflow, a UUID idempotency key and an explicit mode. Omitted mode defaults to `dry_run`.
- The database transaction snapshots the active workflow's exact version and definition, creates the run and job together, and returns the existing job for a duplicate workspace/idempotency key.
- Workers claim jobs under database row locks and lease tokens, renew leases while executing, and stop when a lease is lost or cancellation is requested.
- Registry execution restores outputs for completed checkpointed steps and skips those steps on resume.
- Credentials are resolved server-side for the exact connection selected on each step; credentials are not copied into the saved definition or run history.
- Retry policy is operation-specific. Resend's stable idempotency key is required before any automatic live retry. Other uncertain provider writes remain single-attempt unless a separate verified contract explicitly allows retry.
- Permanent validation, authorization, configuration or provider-rejection failures are terminal; retryable failures use bounded backoff and dead-letter handling.
- Signed webhook ingress verifies signature, endpoint/workspace binding, timestamp and event identity before queueing. Duplicate events reuse the same idempotent dispatch.
- Scheduled sweeps are recovery mechanisms, not a substitute for a continuously running worker. The staging schedule must be enabled and accepted separately.

## 7. Initial integrations

| Integration | V1 purpose | Required proof before live use |
|---|---|---|
| Gemini | Structured lead qualification and workflow generation | Exact workspace connection; provider request succeeds; output passes schema and business validation; usage/error behavior recorded. |
| Resend | Approved agency email notification | Exact workspace connection; sender verified; non-destructive/test verification passed; recipient approved by owner/admin; idempotent send and delivery state confirmed. |
| Signed webhook / approved intake | Receive the new enquiry | Signature, timestamp, endpoint/workspace binding and duplicate-event protections pass in staging. |

Google Calendar, WhatsApp and CRM providers may have catalog or connection support, but are not accepted as live Playbook integrations in this release.

## 8. Security, privacy and operational requirements

- Row-level security and workspace authorization must protect workflows, leads, run records, decisions, connections and credentials.
- Workspace owners/admins manage integration connections and provider-operation approvals.
- Credentials use the encrypted workspace secret store (current v2 writes use AES-256-GCM with workspace/provider/connection-bound associated data); browser code and workflow definitions never receive the secret value.
- The worker rechecks workspace, provider, connection ID, connected/tested status and operation approval at execution time.
- Raw webhook lead data stays in the private execution payload where required for processing; checkpoints and user-facing logs retain redacted bounded output or safe event metadata and a payload digest.
- Contact follow-ups require recorded consent text, timestamp, contact preference and current consent state. Withdrawal, customer response or agent takeover stops pending sends.
- All live gates remain off by default in a fresh environment. Staging acceptance must use approved test recipients and synthetic/test leads.
- Production is outside this acceptance scope. A green CI run or READY Preview does not authorize Production deployment or customer traffic.

## 9. First-pilot release gates

The first commercial pilot is accepted only when all of these pass:

1. **Authenticated workspace:** real staging owner/admin sign-in succeeds; a lower-privilege member cannot manage connections or approve actions.
2. **Connections:** real Gemini and Resend accounts are saved, independently tested, selected by exact connection ID and kept private from browser responses and logs.
3. **Generation:** a normal real-estate enquiry prompt produces a valid registry-backed Playbook draft; an unsupported operation, malformed graph or invalid input is rejected; no draft is auto-activated or executed.
4. **Billing:** successful generation consumes one credit in Rexnora-credit mode; provider, validator, repair, timeout and save failures consume zero; duplicate idempotency keys do not create a second charge.
5. **Safe Preview:** the exact saved version is previewed with synthetic data and produces no provider call or external mutation.
6. **Live controlled run:** only after owner/admin approval and staging-only live gates, a synthetic enquiry is qualified by Gemini and an approved agency notification is accepted by Resend.
7. **Reliability:** duplicate intake/dispatch does not create duplicate jobs or notifications; lease loss, cancellation, transient failure, retry exhaustion and dead-letter behavior are verified.
8. **Consent:** follow-up authorization is tested for valid consent, withdrawn consent, expired lease, changed recipient, customer response and agent takeover.
9. **Visibility:** the lead activity and run history show the actual result; provider acceptance is not confused with final delivery.
10. **Customer acceptance:** the pilot agency reviews and accepts the workflow, recipient policy, message content and recovery procedure.

No real customer traffic is enabled merely because the code is merged or a Preview deployment is READY.

## 10. Current baseline and open gates

At the recorded baseline commit `da6e3c8`:

**Present in code or automated checks:** Playbooks-first architecture, registry-backed generation and validation, safe mock testing, a PostgreSQL durable queue, workspace-scoped encrypted connections, Gemini/Resend integration foundations, consent-aware follow-up authorization, and successful exact-head CI/migration/database integration checks.

**Not yet proven as customer acceptance:** authenticated end-to-end browser execution, real workspace Gemini and Resend provider acceptance on the current Preview, a complete real-estate enquiry-to-notification run, and pilot-agency sign-off. The current Outcome Ledger is based on lead activity and delivery records; it is not yet a complete event-sourced record of every rule evaluation and provider attempt.

The Groq HTTP 400 and Cloudflare successful-response/schema-rejection cases must remain separate diagnostic paths. Current source and public API references establish the request contract and validator boundary, but the retained Preview logs do not establish the exact historical provider request/response for those incidents. Do not declare either incident fixed solely from serializer inspection.

## 11. Scope-change rule

Any addition of a live provider, new external write, new autonomous action, or broader retry policy requires:

1. a registered operation schema and explicit provider mapping;
2. a workspace connection and per-operation permission contract;
3. credential isolation, recipient/consent policy and idempotency evidence;
4. failure-injection and duplicate/replay tests;
5. exact-head CI and clean migration replay where applicable;
6. authenticated staging acceptance before the feature can be called live-ready.

Until the first agency accepts the initial Playbook, prioritize correctness, recovery, visibility and provider acceptance over expanding the connector catalogue.
