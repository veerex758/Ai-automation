import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { validateDefinition } = require("../lib/workflows/validate-definition.cjs");

const route = readFileSync(new URL("../app/api/business-requests/[requestId]/dispatch/route.ts", import.meta.url), "utf8");
const workflowCreateRoute = readFileSync(new URL("../app/api/workflows/route.ts", import.meta.url), "utf8");
const workflowActivationRoute = readFileSync(new URL("../app/api/workflows/[workflowId]/route.ts", import.meta.url), "utf8");
const safeTestMigration = readFileSync(new URL("../supabase/migrations/20261209150000_rexnora_safe_draft_home_services_dry_run.sql", import.meta.url), "utf8");
const sharedDispatchMigration = readFileSync(new URL("../supabase/migrations/20261209160000_rexnora_shared_durable_draft_safe_test.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../supabase/migrations/20261209130000_rexnora_home_services_workflow_dispatch.sql", import.meta.url), "utf8");
const businessRequestMigration = readFileSync(new URL("../supabase/migrations/20261209170000_rexnora_shared_business_request_workflow_dispatch.sql", import.meta.url), "utf8");
const aiCanvasSaveMigration = readFileSync(new URL("../supabase/migrations/20261210100000_rexnora_ai_canvas_save_compat.sql", import.meta.url), "utf8");
const aiGenerationRoute = readFileSync(new URL("../app/api/ai/generate-workflow/route.ts", import.meta.url), "utf8");
const worker = readFileSync(new URL("../lib/workflows/durable-worker.ts", import.meta.url), "utf8");
const runner = readFileSync(new URL("../nodes/workflow-runner.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/dashboard/business-requests/page.tsx", import.meta.url), "utf8");
const dashboard = readFileSync(new URL("../app/dashboard/page.tsx", import.meta.url), "utf8");

test("new workflows can only be created as drafts and activation uses the reviewed path", () => {
  assert.match(workflowCreateRoute, /body\.status !== "draft"/);
  assert.match(workflowCreateRoute, /const status = "draft" as const/);
  assert.doesNotMatch(workflowCreateRoute, /status === "active" &&/);
  assert.match(workflowActivationRoute, /AIVANTA_LIVE_EXECUTION_ENABLED !== "true"/);
  assert.match(workflowActivationRoute, /Run a successful test of this exact saved workflow version before activating it/);
  assert.match(workflowActivationRoute, /Run a successful safe test of every registered step in this exact workflow version before activating it/);
});

test("request dispatch authenticates and checks both permissions before privileged database access", () => {
  assert.match(route, /supabase\.auth\.getUser\(\)/);
  assert.match(route, /"operations\.manage"/);
  assert.match(route, /"workflows\.execute"/);
  assert.match(route, /getOrCreateDefaultWorkspace\(supabase\)/);
  assert.ok(route.indexOf('"operations.manage"') < route.indexOf("createAdminClient()"));
  assert.ok(route.indexOf('"workflows.execute"') < route.indexOf("createAdminClient()"));
});

test("only Home Services requests from the active workspace can use this dispatch path", () => {
  assert.match(route, /\.eq\("workspace_id", workspace\.id\)/);
  assert.match(route, /businessRequest\.industry !== "home_services" && businessRequest\.industry !== "private_clinic"/);
  assert.match(migration, /request_row\.industry <> 'home_services'/);
  assert.match(businessRequestMigration, /request_row\.industry not in \('home_services','private_clinic'\)/);
  assert.match(migration, /r\.id = p_request_id and r\.workspace_id = p_workspace_id/);
  assert.match(businessRequestMigration, /r\.id = p_request_id and r\.workspace_id = p_workspace_id/);
});

test("the workflow must be a valid registered graph with human approval as its first action", () => {
  assert.match(route, /validateRegisteredSteps\(workflow\.definition\.steps\)/);
  assert.match(route, /isApprovalFirstWorkflow\(steps\)/);
  assert.match(route, /mode === "live" && workflowStatus !== "active"/);
  assert.match(route, /mode === "dry_run" && !\["draft", "active"\]/);
  assert.match(safeTestMigration, /p_execution_mode = 'live' and w\.status = 'active'/);
  assert.match(safeTestMigration, /p_execution_mode = 'dry_run' and w\.status in \('draft','active'\)/);
  assert.match(sharedDispatchMigration, /p_execution_mode = 'live' and w\.status = 'active'/);
  assert.match(sharedDispatchMigration, /p_execution_mode = 'dry_run' and w\.status in \('draft','active'\)/);
  assert.match(sharedDispatchMigration, /grant execute on function public\.dispatch_workflow_execution[^;]*to service_role/);
  assert.match(sharedDispatchMigration, /revoke all on function public\.dispatch_workflow_execution[^;]*from public, anon, authenticated/);
  assert.match(route, /APPROVAL_MUST_BE_FIRST_ACTION/);
  assert.match(migration, /workflow_row\.definition -> 'steps' -> 1 ->> 'nodeId' is distinct from 'approval'/);
  assert.match(migration, /workflow_row\.definition -> 'steps' -> 1 ->> 'operationId' is distinct from 'request'/);
  assert.match(migration, /where item\.step ->> 'kind' = 'trigger'/);
});

test("workflow input is built from the saved request, not caller-provided fields", () => {
  assert.match(migration, /'businessRequest'/);
  assert.match(migration, /'customerName', request_row\.customer_name/);
  assert.match(migration, /'requestedService', request_row\.requested_service/);
  assert.match(migration, /'consentStatus', request_row\.consent_status/);
  assert.match(migration, /'serviceArea', coalesce\(request_row\.service_area, ''\)/);
  assert.match(migration, /'requestSummary', coalesce\(request_row\.request_summary, ''\)/);
  assert.match(route, /Object\.keys\(body\)\.some\(\(key\) => !\["workflowId", "mode"\]\.includes\(key\)\)/);
});

test("live dispatch is server-gated, provider-qualified, approval-first and consent-aware", () => {
  assert.match(route, /AIVANTA_LIVE_EXECUTION_ENABLED/);
  assert.match(route, /if \(mode === "live"\) \{\s+const livePolicyError = validateDurableLiveSteps\(steps\)/);
  assert.match(route, /mode === "live" && workflowStatus !== "active"/);
  assert.match(route, /mode === "dry_run" && !\["draft", "active"\]/);
  assert.match(route, /businessRequest\.consent_status !== "granted"/);
  assert.match(route, /businessRequest\.contact_preference/);
  for (const provider of ["sendgrid", "mailgun", "postmark"]) {
    assert.match(route, new RegExp('"' + provider + '"'));
  }
  assert.match(route, /whatsapp_business/);
  assert.match(route, /send_template/);
  assert.match(route, /outboundChannels\.includes\("unsupported"\)/);
  for (const provider of [
    "telegram", "discord", "microsoft_teams", "zendesk", "freshdesk",
    "twilio_voice", "x_twitter", "linkedin", "facebook_pages", "instagram",
    "tiktok", "mailchimp", "cal_com", "google_calendar", "http_request",
  ]) assert.ok(route.includes('"' + provider + '"'), provider);
  assert.match(route, /E\.164 format/);
  assert.match(route, /targetsSavedCustomerContact/);
  assert.ok(route.includes("/^\\+[1-9]\\d{7,14}$/"));
  assert.match(route, /manual\.payload\.businessRequest\./);
  assert.match(route, /Fixed or alternate recipients are blocked/);
  assert.match(page, /window\.confirm/);
});

test("dispatch is atomic, workspace-bound and idempotent with one run linked to the request", () => {
  assert.match(migration, /for update/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /public\.dispatch_workflow_execution\(/);
  assert.match(migration, /set workflow_run_id = new_run_id/);
  assert.match(migration, /previous_run\.mode = 'dry_run'/);
  assert.match(migration, /r\.workflow_run_id = previous_run\.id/);
  assert.match(migration, /j\.idempotency_key = p_idempotency_key/);
  assert.match(migration, /is distinct from request_row/);
  assert.match(migration, /revoke all on function public\.dispatch_home_services_request_workflow/);
  assert.match(migration, /grant execute on function public\.dispatch_home_services_request_workflow[^;]*to service_role/);
});

test("the existing durable worker is woken only after the atomic dispatch commits", () => {
  assert.match(route, /after\(async \(\) =>/);
  assert.match(route, /await runDurableWorker\(\)/);
  assert.match(route, /deterministicIdempotencyKey/);
});

test("the Business Requests inbox exposes safe-test and approval-gated live controls", () => {
  assert.match(page, /dispatchBusinessRequest\(request, "dry_run"\)/);
  assert.match(page, /\["draft", "active"\]\.includes\(workflow\.status\.toLowerCase\(\)\)/);
  assert.match(page, /selectedWorkflowForRequest\(request\.id\)\?\.status\.toLowerCase\(\) !== "active"/);
  assert.match(page, /Activate before live use/);
  assert.match(page, /dispatchBusinessRequest\(request, "live"\)/);
  assert.match(page, /Queue live approval/);
  assert.match(page, /Test safely/);
  assert.match(page, /The workflow must pause at its first human-approval step/);
});

test("AI workflow generation remains vendor-neutral in errors and provider diagnostics", () => {
  assert.match(aiGenerationRoute, /createWorkspaceAIGateway\(workspace\.id\)/);
  assert.doesNotMatch(aiGenerationRoute, /error:\s*"[^"]*Gemini|Gemini\x27s/);
  assert.doesNotMatch(aiGenerationRoute, /latestSuccessfulProvider = "gemini"/);
  assert.doesNotMatch(aiGenerationRoute, /latestAttemptProvider = "gemini"/);
  assert.match(aiGenerationRoute, /AI_PROVIDER_ID_MISSING/);
  assert.match(aiGenerationRoute, /configuredModelForProvider/);
});

test("canvas validation accepts only ai.generate_text through the shared workspace gateway", () => {
  const definition = {
    version: 1,
    nodes: [
      { id: "manual", type: "trigger", title: "Manual request", description: "Start from a saved request.", settings: { event: "manual" } },
      { id: "qualify", type: "action", title: "Qualify request", description: "Prepare an internal qualification.", settings: { provider: "ai", operation: "generate_text" } },
    ],
    edges: [{ id: "manual_to_ai", source: "manual", target: "qualify", label: "next" }],
  };
  const accepted = validateDefinition(definition);
  assert.ok(accepted.definition, accepted.error || "ai.generate_text should be accepted");

  const rejected = validateDefinition({
    ...definition,
    nodes: definition.nodes.map((node) => node.id === "qualify"
      ? { ...node, settings: { provider: "ai", operation: "send_message" } }
      : node),
  });
  assert.equal(rejected.error, "Choose an operation that matches the selected service.");
});

test("database canvas validation permits only the registered provider-neutral AI operation", () => {
  assert.match(aiCanvasSaveMigration, /action_provider not in \('internal', 'email', 'slack', 'webhook', 'ai'\)/);
  assert.match(aiCanvasSaveMigration, /action_operation not in \('create_task', 'send_email', 'send_message', 'http_request', 'generate_text'\)/);
  assert.match(aiCanvasSaveMigration, /action_provider = 'ai' and action_operation <> 'generate_text'/);
  assert.match(aiCanvasSaveMigration, /create or replace function private\.save_workflow_definition_legacy/);
});

test("Home Services quick-start creates a safe inactive approval-first workflow draft", () => {
  assert.match(dashboard, /createHomeServicesStarter/);
  assert.match(dashboard, /status: "draft"/);
  assert.match(dashboard, /nodeId: "approval", operationId: "request"/);
  assert.match(dashboard, /nodeId: "ai", operationId: "generate_text"/);
  assert.match(dashboard, /nodeId: "slack", operationId: "send_message"/);
  assert.ok(dashboard.indexOf('id: "approval"') < dashboard.indexOf('id: "qualify"'));
  assert.ok(dashboard.indexOf('id: "qualify"') < dashboard.indexOf('id: "notify"'));
  assert.match(dashboard, /Do not include customer names, email addresses or phone numbers/);
  assert.match(dashboard, /Create Home Services draft/);
  assert.match(dashboard, /router\.push\("\/dashboard\/workflows\/" \+ result\.workflow\.id\)/);
});

test("business request payload preserves optional prompt fields as empty strings", () => {
  assert.match(migration, /'serviceArea', coalesce\(request_row\.service_area, ''\)/);
  assert.match(migration, /'requestSummary', coalesce\(request_row\.request_summary, ''\)/);
});

test("manual request payload is available to dry-run and live workflow simulation", () => {
  assert.match(worker, /steps\[0\]\?\.nodeId === "manual"/);
  assert.match(worker, /job\.payload\.input as Record<string, unknown>/);
  assert.match(runner, /step\.kind === "trigger" && step\.nodeId === "manual"/);
});

test("manual trigger run history and checkpoints omit customer identifiers and free text", () => {
  const start = worker.indexOf("function safeManualTriggerOutput");
  const end = worker.indexOf("function boundedOutput", start);
  assert.ok(start >= 0 && end > start);
  const projection = worker.slice(start, end);
  for (const field of ["customerName:", "email:", "phone:", "consentText:", "serviceArea:", "requestSummary:"]) {
    assert.doesNotMatch(projection, new RegExp(field));
  }
  assert.match(projection, /serviceAreaProvided:/);
  assert.match(projection, /requestSummaryProvided:/);
  assert.match(worker, /step\.nodeId === "manual" \? safeManualTriggerOutput\(job\)/);
  assert.match(worker, /steps\[index\]\?\.nodeId === "manual" \? safeManualTriggerOutput\(job\)/);
  assert.match(worker, /initialOutputs\[steps\[0\]\.id\] = \{ started: true, payload: job\.payload\.input \}/);
});


test("live Home Services dispatch is restricted to the exact staff-only four-step pilot in both API and SQL", () => {
  for (const [nodeId, operationId] of [
    ["manual", "start"],
    ["approval", "request"],
    ["ai", "generate_text"],
    ["slack", "send_message"],
  ]) {
    assert.ok(route.includes('["' + (nodeId === "manual" ? "trigger" : "action") + '", "' + nodeId + '", "' + operationId + '"]'));
    assert.ok(businessRequestMigration.includes("nodeId' is distinct from '" + nodeId + "'"));
    assert.ok(businessRequestMigration.includes("operationId' is distinct from '" + operationId + "'"));
  }
  assert.match(route, /HOME_SERVICES_LIVE_PILOT_STEPS/);
  assert.match(route, /HOME_SERVICES_LIVE_PILOT_SCOPE/);
  assert.match(route, /referencesCustomerIdentity/);
  assert.match(businessRequestMigration, /p_execution_mode = 'live'/);
  assert.match(businessRequestMigration, /jsonb_array_length\(workflow_row\.definition -> 'steps'\) <> 4/);
  assert.match(businessRequestMigration, /steps' -> 2 ->> 'kind' is distinct from 'action'/);
  assert.match(businessRequestMigration, /steps' -> 3 ->> 'kind' is distinct from 'action'/);
  assert.match(businessRequestMigration, /item\.step \? 'loop'/);
  assert.match(businessRequestMigration, /customerName\|email\|phone\|consentText/);
});


test("database canvas save validation accepts the same bounded action delays as the application validator", () => {
  const definition = {
    version: 1,
    nodes: [
      { id: "manual", type: "trigger", title: "Manual request", description: "Start from a saved request.", settings: { event: "manual" } },
      { id: "followup", type: "action", title: "Wait before follow-up", description: "Use a bounded follow-up delay.", settings: { provider: "internal", operation: "create_task", delay: "15_minutes" } },
    ],
    edges: [{ id: "manual_to_followup", source: "manual", target: "followup", label: "next" }],
  };
  const accepted = validateDefinition(definition);
  assert.ok(accepted.definition, accepted.error || "15-minute action delay should be accepted");

  const rejected = validateDefinition({
    ...definition,
    nodes: definition.nodes.map((node) => node.id === "followup"
      ? { ...node, settings: { ...node.settings, delay: "unbounded" } }
      : node),
  });
  assert.equal(rejected.error, "Choose a supported follow-up delay.");
  assert.ok(aiCanvasSaveMigration.includes("setting_key not in ('provider', 'operation', 'recipient', 'message', 'url', 'delay')"));
  assert.ok(aiCanvasSaveMigration.includes("node_settings ->> 'delay' not in ('immediate', '15_minutes', '1_hour', '1_day')"));
});
