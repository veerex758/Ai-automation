# Rexnora 99% Readiness Roadmap

**Owner:** Lead Engineering  
**Created:** 2026-11-14  
**Updated:** 2026-12-08  
**Baseline:** Read-only audit of repository `veerex758/Ai-automation`, main snapshot `b2ed613bd9e2f3762fd485e1dbe688af015c412a`  
**Target:** A dependable, secure, commercially usable Rexnora release that can onboard real customers and deliver measurable automation value.

> This is an execution roadmap, not a claim that the product is already 99% ready. The audit's 57/100 estimate is a product-fit heuristic, not a test result. Progress will be recalculated only from verified implementation and acceptance evidence. "99%" means the defined product scope and release gates are satisfied; it does not mean every possible integration or future feature exists.

---

## 1. Product definition and non-negotiable journey

Rexnora is an AI-first automation platform for beginners through developers. Its primary journey is:

1. A user describes an outcome in natural language.
2. Rexnora uses its shared AI gateway to select an approved provider/model for the task and generates a valid workflow using registered operations.
3. The user can inspect, edit and understand the workflow and its connections.
4. The user can test the exact saved version without causing unintended external side effects.
5. The user explicitly activates it after permissions, connections, quotas and safety checks pass.
6. Rexnora executes it reliably, reports each step, retries safely where appropriate, and records measurable outcomes.
7. The user can monitor usage, failures, costs and business value.

**Commercial focus through 2026-12-31:** prove two verticals on the same SaaS and workflow foundation:

1. **Home Services & Trades:** HVAC, roofing, plumbing and solar businesses. First complete workflow: enquiry captured → service type/location/urgency qualified → safe next step or estimate/appointment request routed → business notified → result and follow-up status visible.
2. **Private Clinics & Aesthetics:** dental practices, MedSpas and physiotherapy clinics. First complete workflow: appointment enquiry captured → administrative request details checked → staff-approved booking or callback task routed → patient-facing confirmation sent only after authorization → result and follow-up status visible.

Real Estate remains supported on its existing foundations, but is not a near-term expansion priority. Do not build three separate products. One shared platform and runtime must serve all verticals through validated industry adapters and configuration.

### Cross-industry architecture rules

- Multi-tenancy is a foundation, not a vertical feature. Every case, decision, memory item, event, credential and metric must be scoped to the authenticated workspace and enforced server-side; UI filters alone are insufficient.
- Use one workflow engine, operation registry, versioning system, execution queue, AI gateway, credential system and approval lifecycle. Add an industry adapter or schema only where the business domain genuinely differs.
- Do not enable Home Services or Clinics by merely adding names to the current Playbook industry allowlist. The current Playbook implementation and decision persistence are coupled to real-estate leads; preserve that working path while defining and testing a reusable cross-industry contract.
- Route tasks by explicit task type, risk and complexity. Use the lowest-cost model that has fresh, task-specific quality qualification for bounded classification, extraction and formatting. Reserve stronger reasoning models for tasks that demonstrably need them. If no eligible model meets the required quality, cost and latency gates, fail safely or request human review; never silently use an unqualified model.
- Confidence is one signal, not an authorization mechanism. Calibrate confidence against labelled outcomes. High-impact actions and configured risk triggers always require approval regardless of score.
- Self-repair must be bounded and schema-specific. Retry only operations with proven idempotency; uncertain external outcomes must be reconciled or moved to a visible human task, never blindly resent.
- Keep one human-readable, workspace-scoped execution history. First assess and extend the existing public.audit_events table (already RLS-scoped and written by workflow-save/dry-run database functions) together with workflow run/step records. Add a new event store only if a demonstrated schema limitation justifies it; never create competing audit logs per vertical.
- Business memory must be workspace-isolated, permissioned, source-attributed and retention-aware. Start with approved SOPs, service/pricing rules and relevant customer history; retrieve only the minimum context required for a task.
- Report measured business outcomes. Mark estimates as estimates and never present influenced revenue, hours saved or model confidence as verified facts without a defined measurement method.

## 2. Delivery rules

- Main branch is the release source of truth. Work in focused branches and pull requests; do not make unreviewed direct-main changes.
- An open PR is not shipped. A passing CI run on an old SHA is not evidence for a newer SHA.
- Every merge requires exact-head CI: tests, lint, type-check, production build, migration replay and applicable database integration checks.
- A skipped check is **not** a pass. Record why it was skipped and supply an equivalent acceptance check where required.
- Static/source-contract tests do not replace authenticated staging, real provider sandbox checks or customer acceptance.
- Keep live execution fail-closed. No secret, credential, production data, real payment, or production migration changes without explicit authorization and a verified release plan.
- Use the shared model-agnostic gateway for product AI. Provider/model selection must respect workspace billing mode, credentials, capability, task-specific quality qualification, cost and latency limits. Gemini may remain the configured default; do not hardcode a provider into a vertical or silently broaden fallback.
- Count integrations honestly: catalogue entry, registry mapping, executable operation, credential connection, provider verification and customer acceptance are different states.
- Keep scope focused on one complete Home Services workflow and one complete Clinics workflow by 2026-12-31. Retain Real Estate without expanding it during this milestone.

## 3. Staged delivery plan

Completed-stage evidence is maintained in [REXNORA_ENGINEERING_BASELINE_2026-11-15.md](./REXNORA_ENGINEERING_BASELINE_2026-11-15.md). The detailed Stage 0 section is removed; only active stages remain below.

### Stage 1 — AI-generated workflows must be real graphs

**Objective:** Make the defining AI-first experience produce workflows the runtime can actually execute.

**Work**
- Complete and verify #207 graph-generation work: explicit nodes and edges, registered operation IDs, validated inputs, condition branches and reachability.
- Ensure the canvas renders generated nodes and edges faithfully and supports edit, save, reload and version identity.
- Validate endpoints, branch sources, cycles, unreachable nodes, missing required inputs and unsupported operations.
- Ensure generated drafts are review-only. Generation must never activate or execute a workflow.
- Route generation through the shared gateway; preserve configured provider precedence, approved workspace credentials, quality qualification and explicit fallback policy. Test that a task never uses a provider/model outside its allowed route.
- Add tests for malformed model output, unknown operations, invalid edges, partial graphs and model/provider errors.
- Show useful validation errors in the UI, not raw internal exceptions.

**Exit gate**
- Prompt → shared AI gateway → valid graph → editable canvas → save → reload works in authenticated staging.
- Conditional branches survive save/reload and execute the expected branch in a controlled test.
- Invalid model output is rejected safely.
- No workflow executes from generation alone.
- Runtime evidence records the actual provider/model and shows that it was eligible for the task, workspace billing mode and quality policy.

### Stage 2 — Safe, durable and observable workflow execution

**Objective:** Make activation and execution trustworthy beyond the original three-step demo.

**Work**
- Verify the generic activation path in #207 against the exact saved workflow version, registered operations, workspace connections, operation approvals and live-execution controls.
- Keep dry-run and live execution clearly separate.
- Verify worker lease renewal, lease-loss aborts, checkpoints, retries, idempotency, cancellation, resume and finalization.
- Ensure a retry cannot duplicate an email or other external side effect when the provider supports idempotency; otherwise document and enforce a safe policy.
- Verify signed webhook ingress, timestamp/signature checks, replay protection, event receipts and durable queue dispatch.
- Prove scheduler behavior with real staging schedules; do not call a dry-run scheduler production-ready.
- Surface run status, step status, timestamps, retry reason, cancellation and actionable failure details.
- Add dead-letter handling and an operator recovery path for permanently failed jobs.

**Exit gate**
- Manual execution and signed-webhook execution pass in authenticated staging.
- A deliberately induced transient failure retries correctly without duplicate business side effects.
- Cancellation and lease-loss tests prove that stale workers cannot continue live operations.
- The exact workflow version and execution trace are auditable.
- Scheduler claims are limited to the behaviors actually tested.

### Stage 3 — Integration registry, credentials and provider truth

**Objective:** Make integrations dependable, not merely numerous.

**Work**
- Preserve the registry as the single source of truth for executable operations, schemas, permissions and provider mappings.
- Reconcile the current audited baseline (122 executable nodes; 100 provider catalogue entries) with generated inventory documentation and tests.
- For each provider, track distinct statuses: listed, registry-mapped, executable, credentials configured, connection verified, sandbox-tested, live-tested and customer-accepted.
- Build and verify the workspace connection lifecycle: connect/configure, encrypt and store credentials, test, rotate/revoke, permission-check and disconnect.
- Ensure secrets never reach the browser, logs, generated workflow definitions or model prompts.
- Verify workspace-scoped credentials and operation approvals at activation and immediately before each live operation.
- Maintain fail-closed provider allowlists. Do not enable every catalogue entry for live execution by default.
- Expand real-provider verification only for operations required by the two vertical pilots. Prioritize the smallest dependable provider set for intake, notifications and appointment/estimate handoff; verify each connection and operation before advertising it.
- Keep MySQL/MongoDB driver verification evidence separate from end-to-end product acceptance evidence.

**Exit gate**
- Every operation used by the pilot has a tested schema, permission policy and verified staging connection.
- Cross-workspace credential and workflow access tests pass.
- Revoked or missing credentials block execution before external side effects.
- Inventory reports the real state for every provider; no claim that all 100 are live-verified.

### Stage 4 — Two industry pilots: prove customer value end to end

**Objective:** Make Home Services & Trades and Private Clinics & Aesthetics genuinely usable on one shared platform by 2026-12-31. Real Estate remains supported but is not expanded in this stage.

**Shared implementation**
- Reuse the existing workspace model, workflow definitions and versions, graph validator, operation registry, durable worker, shared AI gateway, workspace credentials, activity/run history and notification controls.
- Define a small industry-adapter contract for validated intake fields, qualification output, deterministic business rules, required approvals and outcome mapping. Keep industry-specific logic out of the generic worker.
- Preserve the existing real-estate Playbook path. Do not broaden its real-estate-specific lead/decision tables by changing an enum or copying its pipeline into two new verticals.
- Use one approval lifecycle and one auditable execution history across the new verticals. Reuse the durable worker's existing pause/resume queue mechanism for waiting approvals; add no second execution queue. Pending decisions must bind to workspace, workflow run/version, action, subject, actor and expiry. Adapt the current real-estate decision path rather than copying its pipeline.
- Reuse one provider operation registry and one idempotency/retry policy. Do not build vertical-specific execution queues or credential stores.

**Home Services & Trades pilot**
- Validate enquiries for HVAC, roofing, plumbing and solar using one shared intake/qualification contract with trade-specific allowed values.
- Capture only the details needed to route the request: contact preference, service type, service area, job description, urgency and optional customer-supplied photos where the selected channel safely supports them.
- Classify and route routine requests using a qualified low-cost model; escalate unclear, urgent, disputed or custom-pricing requests to a human.
- Create a quote/estimate request or a callback/inspection task. Do not invent a price, promise a technician slot or confirm availability without an approved business rule and verified integration.
- Notify the approved business recipient and show enquiry status, owner, follow-up and final outcome.

**Private Clinics & Aesthetics pilot**
- Validate appointment enquiries for dental, MedSpa and physiotherapy practices using a separate, minimal administrative intake schema.
- Collect only the minimum information needed to route an appointment request. Keep clinical notes, diagnoses, prescriptions and unnecessary health details out of prompts, logs and general business memory.
- Support administrative routing, booking requests, confirmation and reminders only where the relevant calendar/booking integration and permission are verified.
- Route symptoms, treatment suitability, medication, emergencies, complaints and other clinical or high-impact questions to qualified clinic staff. The AI must not diagnose, prescribe, recommend treatment or independently determine clinical urgency.
- Keep patient-facing messages factual and limited to approved clinic wording; do not confirm an appointment until availability and booking success are verified.

**Shared acceptance gates**
- Each vertical has at least one complete, repeatable staging workflow from approved test intake to a persisted result, visible audit timeline and safe follow-up/recovery.
- Each workflow runs in two separate test workspaces; cross-workspace reads, writes, decisions, credentials and memory are denied.
- Approval, edit, rejection, expiry, duplicate intake, uncertain provider outcomes and manual fallback are tested.
- No live external message, appointment, quote or customer action occurs in tests unless a separate provider-specific acceptance explicitly authorizes it.
- A representative business user from each vertical confirms that the workflow solves the stated operational problem. Until this happens, label the vertical technically tested but not commercially validated.

### Stage 5 — AI agents: honest, bounded capability

**Objective:** Make the agent feature useful without presenting a limited model chat as autonomous automation.

**Work**
- Verify the existing model-only execution label and clearly communicate the current boundary.
- Define a narrow, permissioned tool contract for agents; start with read-only workflow and integration discovery.
- Keep tool calls workspace-scoped, bounded by rounds/output/time and fully audited.
- Add prompt-injection and untrusted-data defenses for workflow content, provider responses and webhook payloads.
- Ensure agents cannot activate workflows, send messages, modify credentials or trigger external side effects unless a separate, explicit approval path is implemented.
- Provide test runs, tool-call traces, clear failure reasons and usage accounting.
- Replace client-side keyword/regex clarification gates with a structured gateway planner response; carry clarification answers into the next planning turn.
- Surface deterministic complexity reasons and a specific smaller-first-workflow recommendation instead of a generic generation error.
- Expand to write/action tools only after approval, confirmation and rollback behavior are designed and tested.

**Exit gate**
- Agent tool calls are restricted, auditable and isolated by workspace.
- Limits and error handling are tested.
- UI accurately distinguishes read-only assistance from actions the agent is not allowed to perform.

### Stage 6 — SaaS foundations: workspaces, usage, billing and operations

**Objective:** Make Rexnora operable as a paid multi-tenant service.

**Work**
- Review and verify #208 before merge; it is the base for #210.
- Prove workspace creation/switching, invitations, role assignment, owner transfer and server-side permission enforcement.
- Prove usage metering is atomic and idempotent across manual, webhook and scheduled runs, including AI generation and agent usage.
- Verify quota reservation, release on failure, over-limit behavior, warnings and plan enforcement.
- Test billing checkout, signed webhook verification, idempotent settlement, pending-payment reconciliation, failed-payment behavior, cancellation and paid-through access.
- Keep #210 recurring Stripe/Paystack and tax invoices behind separate provider/legal acceptance. Do not issue legally represented tax invoices until seller identity and jurisdiction rules are confirmed.
- Verify operational dashboards, worker heartbeats, queue/dead-letter visibility, alerts and alert-delivery history.
- Confirm billing and operations data are workspace-isolated and permissions are enforced server-side.

**Exit gate**
- A staging workspace can subscribe/pay in provider sandbox, receive correct entitlements, consume usage and see accurate billing/usage history.
- Duplicate or forged payment webhooks cannot grant duplicate entitlements.
- Role and workspace isolation tests pass.
- Failed payments, cancellation and paid-through access behave as documented.
- No live-money acceptance is claimed without provider sandbox evidence and explicit finance approval.

### Stage 7 — Rexnora brand, UX and onboarding quality

**Objective:** Deliver one coherent, professional product experience on mobile and desktop.

**Work**
- Complete #211 only after reviewing the actual diff and exact-head checks.
- Audit every logo, favicon, metadata title/description, visible brand name, old Aivanta theme import, CSS token and page-level reference.
- Ensure the approved Rexnora mark and visual system are used consistently across marketing, authentication, dashboard, builder, agents, integrations, billing, marketplace and operational pages.
- Verify responsive layouts at phone, tablet and desktop widths, especially the previously reported mobile-only page error.
- Improve first-run onboarding: create workspace, connect required provider, generate first workflow, review, test, activate and monitor.
- Add empty, loading, error, success, permission-denied and quota states for primary journeys.
- Improve accessibility: keyboard navigation, focus states, labels, contrast, reduced motion and screen-reader semantics.
- Remove obsolete Aivanta naming where it is customer-visible; retain historical/internal identifiers only where renaming would be unsafe or unnecessary.

**Exit gate**
- No unintended legacy Aivanta branding remains in customer-facing pages or metadata.
- Approved logo and palette render consistently.
- Primary user journey works on mobile and desktop with no blocking responsive errors.
- A first-time user can complete onboarding without engineer intervention.

### Stage 8 — Marketplace and broader platform expansion (deferred)

**Objective:** Expand the ecosystem only after the core automation product and pilot are dependable.

**Work**
- Revisit #209 after the core workflow, pilot and SaaS gates are met.
- Verify publisher identity, independent review, immutable version/hash binding, revocation and re-verification.
- Prove staged install/update/rollback without replacing the currently active workflow before explicit apply.
- Keep sandbox checkout isolated from real purchases, entitlements and provider charges.
- Complete provider sandbox, settlement, refund, dispute and reconciliation tests before enabling real-money marketplace flows.
- Add integrations based on customer demand and verified support capacity, not catalogue size alone.

**Exit gate**
- Installation, update, rollback, revocation and uninstall are safe and auditable.
- Sandbox and real-money paths are strictly separated.
- Payment and marketplace claims are backed by provider and operational acceptance.

### Stage 9 — Release hardening and customer acceptance

**Objective:** Establish that the system is safe to launch and support.

**Work**
- Run the complete regression suite on the exact release candidate SHA.
- Complete clean migration replay and authenticated staging tests from a fresh workspace.
- Run security review for authentication, authorization, RLS, secrets, webhook validation, SSRF/network boundaries, input validation, rate limits and audit logs.
- Test backup/restore and document incident response, rollback and support escalation.
- Add monitoring for API errors, worker lag, queue age, provider failures, latency and usage anomalies.
- Confirm privacy notice, terms, data retention/deletion behavior and customer-facing provider disclosures are ready before onboarding customers.
- Run the Home Services and Clinics pilot acceptance scripts with controlled data and capture separate evidence for each. Keep the existing Real Estate path regression-tested.
- Prepare release notes, known limitations, support runbook and rollback instructions.

**Exit gate**
- Exact release candidate passes all required checks; no required job is silently skipped.
- No unresolved critical/high-severity security or data-isolation issue.
- Authenticated staging acceptance is signed off.
- At least one pilot customer accepts the outcome.
- Rollback and incident response procedures have been exercised.

---

## 4. Readiness scorecard

The score is evidence-weighted. Each category is scored only when its exit evidence exists; planned work and open PRs score zero as shipped capability.

| Category | Weight | Evidence required for full credit |
|---|---:|---|
| AI workflow generation and graph UX | 15% | Provider-neutral graph generation through the workspace AI gateway, branch correctness, edit/save/reload, invalid-output handling |
| Execution lifecycle and reliability | 15% | Activation, worker safety, retries, idempotency, cancellation, webhooks and schedules |
| Integrations and credentials | 12% | Accurate registry inventory, secure workspace connections, verified pilot providers |
| Security and tenant isolation | 12% | Authenticated cross-workspace tests, secret protection, permissions and webhook defenses |
| Two vertical pilots and customer value | 15% | One end-to-end Home Services workflow and one Clinics workflow, with isolated workspaces, persisted outcomes, safe recovery and representative user acceptance |
| AI agents | 6% | Bounded permissioned tools, audit trail, limits and truthful UX |
| SaaS billing, usage and operations | 10% | Correct metering, sandbox payment lifecycle, quotas, dashboards and operational alerts |
| Brand, onboarding and responsive UX | 7% | Complete Rexnora branding, accessible responsive primary journeys |
| Release, support and compliance readiness | 8% | Exact-SHA checks, security review, backup/rollback, policies and support runbook |
| **Total** | **100%** | |

**Readiness bands**
- **0–69%:** Product foundation; not ready for broad customer launch.
- **70–84%:** Controlled pilot candidate; only with explicit limitations and supervised onboarding.
- **85–94%:** Limited commercial launch candidate after customer acceptance and operational sign-off.
- **95–98%:** Release candidate; only minor, non-blocking gaps remain.
- **99%:** Defined release gates passed, core customer outcome proven, no known critical blocker. Remaining 1% represents ongoing learning and real-world variance, not skipped engineering.

A category cannot receive full credit from source inspection alone when its evidence requires a running system, provider sandbox or customer acceptance.

## 5. Pull request handling order

This section replaces the historical November sequence as the active priority. Re-check every PR's current head and checks before promotion.

1. Finish the current read-only architecture audit and close only verified release blockers that affect the shared workflow, gateway, tenant isolation or the two pilot paths.
2. Complete reusable cross-industry contracts before implementing industry-specific behavior. Review the existing Playbook, approval, activity and workflow code first; do not duplicate an existing service or migration.
3. Deliver and test the Home Services pilot on the canonical staging branch.
4. Deliver and test the Clinics pilot on the same shared engine, with stricter data-minimization and staff-escalation rules.
5. Keep AI-agent expansion, Marketplace, new provider catalogue entries, unrelated billing expansion and broader Real Estate work deferred unless a verified pilot blocker requires them.

Every implementation change must target a focused branch and pull request against the canonical staging branch, pass exact-head automated checks, and meet its applicable staging gate. An open PR or successful build is not a release or customer-acceptance result.

## 6. First execution sequence — December 8 to December 31, 2026

One objective: make the first Home Services workflow and the first Clinics workflow work reliably on the same multi-tenant, model-agnostic Rexnora foundation before 2027.

1. **Baseline and blockers:** record the exact staging SHA, inspect existing PRs and deployment evidence, run source-level tests, and separate verified defects from outstanding authenticated acceptance. Do not change production or remote database state as part of the audit.
2. **Shared foundations:** close only demonstrated gaps in tenant enforcement, model/task routing, confidence/risk decisions, safe retries/fallbacks and human-readable execution history. Reuse existing modules and APIs.
3. **Home Services first:** implement one complete, narrow workflow through the shared engine; verify intake, qualification, approval, notification, persistence, duplicate handling and recovery.
4. **Clinics second:** reuse the same engine and approval/audit lifecycle with a minimal administrative intake schema, verified booking permissions and mandatory staff escalation for clinical/high-impact content.
5. **Cross-vertical acceptance:** run both workflows in separate workspaces, exercise provider failure and manual fallback, verify no cross-tenant leakage, and obtain one representative user review per vertical.
6. **Release decision:** report each vertical as technically tested, staging accepted or commercially validated. Do not promote or claim readiness based on source tests alone.

Anything not required to pass these gates stays deferred.

## 7. Engineering status log

### 2026-12-08 — Multi-vertical strategy reset and source audit

- **Baseline:** canonical staging branch `integration/saas-core-stage3-realestate-20261123`, commit `491e64cc2638e87456878cce910d64fe7c4ccf86`. This entry records source inspection; it is not a claim of fresh authenticated staging acceptance.
- **Confirmed reusable foundations:** workspace/membership and permission services; tenant-integrity migration and database isolation tests; shared model-agnostic AI gateway with task-based routing, quality qualification, cost thresholds, provider circuits and bounded retries; workspace provider credentials; versioned workflow definitions; registered operations; durable worker; workflow run/step history; real-estate Playbook rules and a durable Decision Inbox.
- **Confirmed limitations:** the tenant-isolation test and verification document explicitly say they do not prove runtime behavior for every table or API; two-user authenticated acceptance remains a separate gate. The current Playbook industry allowlist, runtime and decision storage are real-estate-specific. The confidence threshold and correction-capable Decision Inbox are implemented in that real-estate path, not as a cross-industry approval service. The existing public.audit_events table is workspace-scoped and is already written by workflow-save and dry-run database functions, but the inspected event types do not provide the complete live input → context → decision rationale → action → outcome trace required for all verticals. Workflow run/step history also exists. Generic dashboard metrics are execution-oriented; richer operational ROI metrics are not yet established. No dedicated tenant knowledge/memory module was found in the inspected staging file inventory.
- **Reliability boundary:** provider retries and circuit handling exist. The workflow runner already supports a durable waiting state: a wait step returns a resume time, the worker checkpoints progress and pauses the existing execution job for later resumption. This is the mechanism to extend for human approvals; do not create another queue. The durable worker deliberately restricts live-action retries to operations with known idempotency behavior. The generic action catalog's internal task action is currently dry-run-only, so it is not yet a verified live manual-task fallback. These are safety boundaries, not reasons to enable unproven side effects.
- **Code duplication warning:** three historical Playbook decision-correction migration files have the same blob content. Preserve migration history; do not repeat the duplicate migration pattern or rewrite applied history. Any new persistence change needs one canonical migration and an explicit replay/compatibility test.
- **Not performed:** no remote database mutation, live AI provider call, customer message, appointment, workflow activation or production deployment was performed during this source audit.
- **Exit decision:** strategic scope updated; implementation readiness for either new vertical is **not yet passed**. Continue through the staged gates above without raising the readiness score until evidence exists.


For each stage, record:

- **Status:** Not started / In progress / Blocked / Passed.
- **Branch and PR:**
- **Baseline and final commit SHA:**
- **Files and migrations changed:**
- **Automated checks:** pass/fail/skipped, with run links.
- **Preview and staging evidence:**
- **Provider sandbox/live evidence:**
- **Customer acceptance evidence:**
- **Known limitations and rollback plan:**
- **Exit decision:** Passed / Not passed, with reviewer and date.

Do not advance a stage because code was written. Advance it when its exit gate is demonstrated.

### PR #296 — AI Operations Assistant (2026-12-02)

- **Status:** Merged to the canonical staging branch; Vercel deployment is READY. The five feature-specific authenticated staging smoke checks remain **pending**, so this work is not marked as a completed stage exit.
- **Branch and PR:** `feature/rexnora-ai-operations-assistant-20261202` → `integration/saas-core-stage3-realestate-20261123`; [PR #296](https://github.com/veerex758/Ai-automation/pull/296).
- **Baseline and final commit SHA:** staging base `ec7e7190cec716ba279163ce27dc96cd70648d9d`; PR head `65c550847d9ed51ebcb604603bfb96e756aca76e`; merge commit `568cc0ad77d413479cd0c78ee6f0417a93a8f1eb`. The merge commit and PR head have the same tree SHA (`7b676092afeb70e02aa19011c282ecb44ffaddfd`). The canonical staging branch tip was verified at the merge SHA after merge.
- **Files and migrations changed:** 22 files; 926 additions and 73 deletions. No database migration was added by PR #296.
- **Automated checks on the exact PR head:** CI run `46990972467` — Passed; database service integration run `46990972426` — Passed; Supabase migration replay run `46990972421` — Passed. Authenticated workflow-lifecycle E2E run `46991569100` (run #10) — Passed on the PR head before merge. That E2E covers workflow create/save/dry-run and fail-closed activation; it does **not** exercise all five AI Operations Assistant feature journeys below.
- **Preview and staging deployment:** Vercel deployment `dpl_EkieZV4ioiR6HE3b2PDCgspBQefE` reached `READY`; Git metadata confirms branch `integration/saas-core-stage3-realestate-20261123` and commit `568cc0ad77d413479cd0c78ee6f0417a93a8f1eb`. Staging URL: https://ai-automation-git-integration-saas-core-stage-f2dfbb-veerex-org.vercel.app. Build compiled successfully and generated all 94 static pages. Existing lint warnings remain (unused declarations, hook dependency warnings and image optimization warnings); they did not fail this build.
- **Database integrity:** Supabase staging project `ygclofqxtztnynkljipj` reported `ACTIVE_HEALTHY`. Checks returned zero orphan workflow versions, duplicate workflow versions, orphan workflow runs, orphan workflow-run steps and leftover `E2E draft %` workflows. Eight existing workflows are in draft status. The `create_workflow_with_definition(uuid,text,text,text,jsonb)` RPC exists; EXECUTE is granted to `authenticated` and not to `anon`. The applied migration history includes `20261202225221_rexnora_atomic_workflow_creation` (the migration tool recorded this version; PR #296 itself contains no migration).
- **Runtime/log evidence:** No warning/error/fatal runtime entries were returned for the new preview deployment in the most recent 30-minute query; no matching Supabase edge-log error entries were found after the merge time. A separate aggregated error query showed two earlier `PGRST202` workflow-create failures on the prior deployment `dpl_CTw4ZbU41wF6QR4hrvoCAqP29rNx` at 2026-12-02 22:38:18–22:38:23 UTC, caused by the missing atomic-create RPC. The RPC and applied migration are now present and permission-checked on staging.
- **Feature verification boundary:** Unit/contract coverage in exact-head CI verifies: the builder asks clarification questions for vague requests; draft payloads force `draft` status; Google Sheets connection state maps to the correct provider handoff; activity responses project workspace-scoped metadata without exposing raw step results/inputs; and recognized failure codes receive safe explanations while arbitrary provider text, secrets and stack details are suppressed. These are automated tests, not live authenticated UI acceptance.
- **Authenticated staging smoke tests still required:** (1) save an AI-generated draft and reload it, confirming it remains inactive; (2) submit an underspecified request and confirm clarification handling; (3) choose a missing/unverified app and confirm the handoff opens the matching connection setup and returns to the saved draft; (4) load/refresh the assistant's execution monitor and verify recent runs and diagnosis links are workspace-scoped; (5) trigger or fixture recognized and unknown failures and confirm user-safe explanations with no raw provider text, secrets or stack leakage. The existing manual E2E workflow does not cover these journeys, and no post-merge authenticated run for them is recorded here.
- **Provider/customer acceptance:** No provider live-send or agency acceptance was performed as part of PR #296. No workflow was activated by this verification.
- **Exit decision:** **Not passed for feature-specific authenticated acceptance.** Keep the readiness score unchanged and do not claim the full AI Operations Assistant journey or any broader Stage 2/3/5 exit until the five staging checks above pass on the READY merge deployment.


## 2026-12-06 — PR #300: unified AI Agent gateway and safety boundary

- **Change:** PR #300 merged to the canonical staging branch only as `c993f625bf305914a531e6b8bb17d0aea9cfb3b5`. The AI Agent now uses the workspace AI gateway; agent tool definitions are shared by runtime and benchmark; only three workspace-scoped read-only tools are exposed; unexpected tool arguments are rejected before database access; provider diagnostics are safely correlated; and provider-success telemetry is no longer labelled as a customer-credit debit.
- **Automated verification:** exact-head GitHub Actions passed workflow validation, lint, type-check and build. Supabase clean migration replay and pgTAP passed. The MySQL/MongoDB worker-adapter integration workflow passed.
- **Staging deployment:** Vercel deployment `dpl_GvRu4XWar1vtof5WPEmejcCEoeFj` reached READY for the merged staging commit. The generated route manifest includes the Agent run API and AI workflow-generation API. A filtered error/fatal runtime-log query returned no matching entries for that deployment at verification time.
- **Commercial and safety boundary:** no database migration, production deployment, live model request, customer external action or workflow activation was performed. Agent monthly run allowance accounting was deliberately left unchanged; telemetry wording was corrected without changing entitlement semantics.
- **Acceptance limitation:** CI/build and deployment readiness do not prove authenticated UI behavior or provider inference. No live authenticated Agent model call was run because it would consume BYOK/API balance or workspace AI usage. The five authenticated acceptance journeys recorded under Stage 5/PR #296 remain open; do not increase the readiness score or claim the Stage 5 exit gate based on this merge alone.

## 2026-12-06 — PR #302: correct AI benchmark cost accounting

- **Change:** PR #302 merged to the canonical staging branch as `7ea2b3f02bf9a2ec75cf4d0b5e46d778083be98e`. The benchmark now records cost per actual provider/model attempt, including retries and same-provider backup models; it includes spend from failed task samples in cost per successful operation; and unknown cost on any attempted call fails the cost-qualification gate instead of being reported as artificially cheap.
- **Regression coverage:** tests cover provider-reported cost precedence, token-rate calculation, failed-sample spend, unknown attempt cost, cost-threshold disqualification, and callback wiring for both workflow-generation and direct-provider benchmark paths.
- **Automated verification on exact PR head `46161ecd9a885c35f64f4c2955eb02e3314af2d1`:** CI passed (workflow validation tests, lint, TypeScript type-check, build); database service integration passed; clean Supabase migration replay and pgTAP passed. GitHub Actions runs: CI `47626552474`, database integration `47626552081`, migration replay `47626552486`.
- **Staging deployment:** Vercel preview deployment `dpl_EVv1yEM2gP6DWsybQqAjTrrSR6pZ` was queued for the exact merge commit at the time of verification. Do not describe it as READY until Vercel confirms that state.
- **Scope and safety:** benchmark scripts/tests only; no provider API requests, customer credit reservations/charges, database migration, staging data mutation, customer workflow execution, production deployment or external side effects were performed.
- **Acceptance boundary:** this improves the trustworthiness of model qualification metrics; it does not establish that any provider/model now qualifies. Run the manual provider benchmark only on the canonical staging branch with explicit cost authorization. The five authenticated AI Operations Assistant journeys under PR #296 remain outstanding; readiness score and Stage 5 exit status remain unchanged.

## 2026-12-06 — PR #301: structured semantic workflow intake

- **Change:** PR #301 merged to the canonical staging branch as `a62828735e217d6468d869afc8baf170fb1c2728`. The workflow planner now returns a strict `ready` or `needs_clarification` envelope. Clarification responses contain 1–3 bounded questions and no graph; ready responses pass the existing graph/topology validator. The AI Assistant now asks the planner instead of relying on a client-side keyword/regex gate, carries prior answers forward as JSON-quoted untrusted context, and displays deterministic complexity reasons plus a smaller-first-workflow recommendation.
- **Credit and execution boundary:** clarification returns before the `consume_ai_generation_usage` RPC and the reserved Rexnora generation credit is released in the route's `finally` path. No Rexnora generation credit is consumed for a clarification-only response. This does not waive the user's provider billing on BYOK calls. Workflow output remains an inactive draft; no auto-save, activation, execution or external action was added.
- **Automated verification on exact PR head `9bf08a59c2bb71ded7ed6ada0bfeb8e0ebf0bf30`:** GitHub Actions CI passed workflow validation tests, lint, TypeScript type-check and build; Supabase clean migration replay and pgTAP passed; MySQL/MongoDB database-service integration passed. Runs: CI `47626453720`, migration replay `47626453788`, database integration `47626453780`.
- **Staging deployment:** Vercel deployment `dpl_4xa54f91Ja8gQBVCfLKNixLPYBDz` reached READY for merge commit `a62828735e217d6468d869afc8baf170fb1c2728`. The subsequent current staging head also includes PR #302's benchmark cost-accounting change and roadmap-only documentation commit `2b245afab58d23327019bb11b77b52c715dd1f39`; current deployment `dpl_H1KZbPgv3WUbeUtoCmVgkw9gTTNb` reached READY for that exact head. A filtered error/fatal runtime-log query for the latest deployment returned no matching entries.
- **Scope and acceptance limitation:** no migrations, production deployment, paid/live provider inference, customer external actions or workflow activation were performed. CI and READY deployment do not prove live model behavior; do not run an authenticated clarification/complexity model call without explicit cost authorization. The five authenticated AI Operations Assistant journeys under PR #296 remain outstanding; keep the readiness score and Stage 5 exit status unchanged.

## 2026-12-10 — PR #312: shared pilots and request operations lifecycle

- **Status:** Stage 4 implementation in progress; not staging-accepted or commercially validated.
- **Branch and PR:** `feature/rexnora-ai-gateway-pilots-20261209` → `integration/saas-core-stage3-realestate-20261123`; [PR #312](https://github.com/veerex758/Ai-automation/pull/312).
- **Staging baseline:** canonical staging branch was verified at `4118d7cdea2b1c35167c45c01a89bcb8f6508ca4`. The PR remains open; the staging branch has not been moved or deployed by this work.
- **Pilot foundations:** one shared business-request schema, approval-first dispatch and durable workflow engine for Home Services and Private Clinic; provider-neutral `ai.generate_text`; clinic-safe administrative request projection; shared Decision Inbox context; and worker credit reservation/settlement/release through the existing usage ledger.
- **Request operations added in this continuation:** assigned workspace owner, staff follow-up timestamp, status and controlled industry-specific outcome. The update API checks `operations.manage`; its service-only RPC verifies that both actor and assignee belong to the request workspace. Changes create a `business_request.updated` audit event in the existing `public.audit_events` table. The request inbox shows only the last three events' actor category, timestamp and allowlisted changed-field names.
- **Clinic boundary:** no clinical free-text, patient-facing message, booking or confirmation. Clinic requests cannot be moved to `scheduled`; allowed outcomes are administrative only. A follow-up timestamp is a staff reminder, not an automated message or scheduled execution.
- **Request inbox execution visibility added in this continuation:** each linked business request now resolves only its own workspace-scoped `execution_jobs` metadata and displays state, bounded attempt count, and retry/resume time. The UI links to the existing workspace-scoped Activity run detail page for safe failure diagnosis. No second queue or execution engine was added; job payloads, workflow definitions, checkpoints, leases and provider output are not returned.
- **Automated verification:** exact PR head `c9ec5180c271cb492105aea7cad25e9610fd2f3f` passed CI (workflow tests, lint, type-check and production build), clean Supabase migration replay/pgTAP, and database-service integration. The request-inbox API/UI and regression-test changes are on commit `c34296ffb93d2bb7122e457db3179271909da313`; later commits update the capability-gate and roadmap records. GitHub Actions has not reported a new run for the current PR head. The earlier green results do not validate the added execution summary, so exact-head CI is **pending**. Supabase Preview was skipped because the feature branch is not associated with a Supabase branch.
- **Not performed:** no merge, staging migration, authenticated staging acceptance, real provider inference, external customer message, appointment action or production deployment.
- **Exit decision:** Stage 4 remains **Not passed**. Continue with exact-head automated verification, then authenticated two-workspace staging acceptance, pilot workflow evidence and representative-user review. Do not increase the readiness score based on this PR alone.
