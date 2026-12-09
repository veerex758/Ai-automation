# Durable execution queue

**Implementation baseline:** Rexnora canonical staging branch, `da6e3c8`  
**Purpose:** server-owned, PostgreSQL-backed execution for saved workflow versions

The durable queue is the only supported path for live external workflow actions. A browser request creates or reuses a queue job; a server worker claims it, resolves the exact saved connections and executes the immutable workflow snapshot.

## Guarantees implemented

### Dispatch, versioning and idempotency

- The authenticated dispatch route requires a signed-in workspace user with `workflows.execute` permission.
- The workflow must be active. Dispatch is bound to the selected workflow version.
- A UUID `Idempotency-Key` is required. The database serializes a workspace/idempotency-key pair and creates the run and job in one transaction.
- Repeating the same key for the same workspace/workflow/mode returns the existing job and run. Reusing it for a different workflow or execution mode is rejected.
- The job stores an immutable copy of the exact workflow version and definition. A later edit does not change an already queued job.
- Omitted execution mode defaults to `dry_run`. Live mode is explicit and rejected unless the server-side live gate is enabled.

### Worker claims, leases and cancellation

- Workers claim jobs under database row locks with `SKIP LOCKED`; one claim pass claims at most one job.
- Each claim has a lease token and bounded lease. The worker renews its lease while executing and checks for cancellation.
- A lost lease or cancellation aborts the execution signal. A worker cannot finalize a job using a stale lease token.
- Expired leases can be reclaimed by another worker. A cancellation already recorded on the job wins over expired-lease recovery.
- A successful dispatch schedules an immediate worker wake-up after the dispatch response is committed. The queue remains the source of truth if that wake-up fails.

### Step checkpoints and resume

- Registry-format execution writes a `started` checkpoint before a live step and a bounded completion checkpoint after it.
- On resume, the worker reads successful checkpoints, restores their bounded outputs and skips those completed steps. Loop iteration checkpoints are also recognized.
- Checkpoint input is not persisted as raw step input. Outputs are redacted against known credentials and bounded; oversized or unserializable output is omitted.
- Webhook trigger checkpoints store safe event metadata and the payload SHA-256 digest. Raw webhook input remains only in the private service-owned job payload where required for execution or resume.
- Dry-run execution has no external side effects. A partial dry-run may be safely repeated; a live provider write is not assumed to be safe to replay merely because a worker timed out.

### Retry and dead-letter policy

- Retryable failures are rescheduled with bounded exponential backoff, capped at one hour. Permanent validation, authorization, configuration and provider-rejection failures are not treated as transient.
- Jobs that exhaust their configured attempts are copied to the dead-letter table and their run is marked failed with a safe error code.
- Dry-run dispatch uses a bounded retry budget.
- Live dispatch defaults to one attempt. The application may request up to three only when the workflow includes the Resend `email.send_email` action and every action belongs to the explicit retry-safe allowlist. The database caps live jobs at three attempts.
- The retry-safe allowlist includes Resend email, Gemini qualification/text generation and deterministic internal operations. Resend is the only external write currently described by the code as having a verified provider idempotency contract.
- Each Resend step receives a stable key in the form `rexnora:<job-id>:<step-id>`. The worker stops automatic live retry at the bounded retry window (20 hours from job creation), inside the provider's documented idempotency retention window.
- Gemini may be repeated if a worker fails before its successful checkpoint is saved. That can result in additional provider-side model usage, but it is not an external customer-facing write.
- Other uncertain provider writes remain single-attempt. They require provider reconciliation before an operator starts a new execution. Do not retry them by manually resubmitting with a new idempotency key.

### Live authorization and connections

Live dispatch is fail-closed and requires all applicable gates:

1. Authenticated workspace permission and an active, exact workflow version.
2. Explicit `mode: "live"` and the server-side `AIVANTA_LIVE_EXECUTION_ENABLED=true` gate.
3. Provider-specific live opt-in through the server-side provider allowlist.
4. A current approval for the exact workspace/provider/node/operation.
5. An exact selected connection ID for each authenticated step.
6. A connected and freshly tested workspace connection belonging to the same workspace and provider.
7. Recipient allowlists, consent and other operation-specific controls where applicable.

The worker resolves credentials immediately before the related operation. Generic workspace secrets are decrypted server-side from the encrypted workspace store; Google products use their dedicated encrypted connection store. The browser and saved workflow definition receive connection metadata/IDs, not access tokens or API keys. There is no implicit default-account fallback.

Global live enablement never makes every registry operation live. Unknown mappings, missing approvals, missing/untested connections, cross-workspace IDs and unsupported operations fail closed.

### Webhooks, schedules and error events

- Signed webhook ingress verifies the raw-body signature, timestamp, event ID and endpoint/workspace binding before creating a queue job.
- Duplicate webhook delivery reuses the same idempotent dispatch. The worker requires the verified ingress marker and expected webhook trigger definition before execution.
- Live webhook execution requires both the durable webhook live gate and the global live gate, and remains limited to the approved pilot path.
- Scheduled workflow ingress uses a schedule-occurrence idempotency key. The current scheduler compatibility path remains dry-run; do not describe scheduled customer actions as live-ready without a separate acceptance test.
- Workflow error events are recorded and their subscribers dispatched within one database transaction for live execution, avoiding a gap between recording an error and enqueuing its subscribers.

## Worker wake-up and recovery

The worker is not a continuously running process:

- Authenticated manual dispatch schedules an immediate server-side wake-up after the queue transaction commits.
- The private Vercel Schedule function in `api/worker-sweep.ts` runs every 30 minutes and calls the durable worker only when `AIVANTA_DURABLE_WORKER_SCHEDULE_ENABLED=true` in that environment.
- The schedule function uses Vercel's private `schedule/v1beta` trigger; it is not a public HTTP worker endpoint.
- Keep the schedule flag off in Preview until that environment has passed scheduler acceptance. Test the authenticated dispatch wake-up and the scheduled recovery path separately.

The recovery sweep is a safety net for queued jobs and abandoned leases, not evidence of a continuous-worker SLA. A missed wake-up leaves the job in the durable queue; the scheduled sweep can recover it when enabled.

## Verification coverage

The repository contains an isolated PostgreSQL integration suite for the queue migration and related migrations. The suite covers, among other contracts:

- duplicate dispatch and workspace/idempotency isolation;
- concurrent worker claims and non-overlapping leases;
- exact workflow version/definition snapshots;
- lease expiry and worker-loss recovery;
- pause/resume without consuming an extra attempt;
- cancellation winning over stale-lease recovery;
- retry limits, dead-letter behavior and protected queue access.

The suite refuses destructive setup unless the dedicated test database is explicitly enabled and named `aivanta_test`. It is an isolated CI database test, not a write to staging or Production.

At the baseline documented above, the canonical staging head's CI, clean migration replay and database-service integration workflows passed. Those automated checks do not replace authenticated browser testing or real provider acceptance.

## Known boundaries and follow-up work

- Dead-letter operator recovery UI and controlled reconciliation tools are not yet a customer-facing recovery feature. Live dead letters must not be automatically replayed.
- The first Playbook live path remains Gemini qualification and optional Resend agency notification. WhatsApp delivery, Calendar bookings and CRM writes are not accepted live Playbook actions in this release.
- The Playbook Outcome Ledger currently presents persisted lead activities and delivery records. It is not yet a complete event-sourced trace of every rule evaluation and provider attempt.
- Legacy workflow definitions remain for compatibility. The legacy live compatibility path is tightly restricted to one manual trigger and one Resend email action; new Playbooks must use the canonical registry-backed definition and durable worker.
- A green unit/CI run or a READY Preview does not prove authenticated owner/admin acceptance, a real provider request, agency acceptance or Production readiness.

## Required staging acceptance before live pilot

1. Sign in as a real staging owner/admin and verify lower-privilege users cannot manage connections or approve operations.
2. Save, test and select real Gemini and Resend connections by exact ID; verify secret values never reach browser state, workflow definitions or logs.
3. Dispatch a saved inactive/active test workflow in dry-run mode and prove that no external provider handler is called.
4. Verify explicit activation binds to the exact saved version and that live dispatch rejects unapproved operations, missing connections and unapproved recipients.
5. Run a synthetic lead through the approved intake, Gemini qualification, deterministic rules and approved Resend recipient.
6. Exercise duplicate dispatch, duplicate webhook, transient failure, worker loss, expired lease, cancellation, retry exhaustion and dead-letter outcomes.
7. Exercise consent withdrawal, expired follow-up lease, changed recipient, customer response and agent takeover against the follow-up database authorization gate.
8. Record the pilot agency's acceptance before any real customer traffic.
