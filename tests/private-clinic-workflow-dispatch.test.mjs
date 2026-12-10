import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/business-requests/[requestId]/dispatch/route.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../supabase/migrations/20261209170000_rexnora_shared_business_request_workflow_dispatch.sql", import.meta.url), "utf8");
const schema = readFileSync(new URL("../lib/business-requests/schema.ts", import.meta.url), "utf8");
const dashboard = readFileSync(new URL("../app/dashboard/page.tsx", import.meta.url), "utf8");
const inbox = readFileSync(new URL("../app/dashboard/business-requests/page.tsx", import.meta.url), "utf8");
const worker = readFileSync(new URL("../lib/workflows/durable-worker.ts", import.meta.url), "utf8");
const runner = readFileSync(new URL("../nodes/workflow-runner.ts", import.meta.url), "utf8");

test("Private Clinic dispatch uses the same approval-first registered graph and durable worker", () => {
  assert.match(route, /businessRequest\.industry === "private_clinic" && !isPrivateClinicPilotWorkflow\(steps\)/);
  assert.match(route, /mode === "live" && workflowStatus !== "active"/);
  assert.match(route, /mode === "dry_run" && !\["draft", "active"\]/);
  assert.match(route, /if \(mode === "live"\) \{\s+const livePolicyError = validateDurableLiveSteps\(steps\)/);
  assert.match(migration, /p_execution_mode = 'live' and w\.status = 'active'/);
  assert.match(migration, /p_execution_mode = 'dry_run' and w\.status in \('draft','active'\)/);
  assert.match(route, /dispatch_business_request_workflow/);
  assert.match(route, /runDurableWorker\(\)/);
  assert.match(route, /PRIVATE_CLINIC_PILOT_SCOPE/);
  assert.match(route, /isPrivateClinicPilotWorkflow/);
  assert.doesNotMatch(route, /nodeId: "gemini"/);
  assert.match(migration, /steps' -> 2 ->> 'nodeId' is distinct from 'ai'/);
  assert.match(route, /allowedFields = new Set\(\["requestType", "requestedService", "preferredAppointmentAt"\]\)/);
  assert.match(route, /system\.includes\("private clinic operations team"\)/);
  assert.match(route, /system\.includes\("do not prescribe"\)/);
  assert.match(route, /system\.includes\("do not triage"\)/);
  assert.match(worker, /createWorkspaceAIGateway\(workspaceId\)/);
  assert.doesNotMatch(worker, /excludedProviders:\s*\["gemini"\]/);
  assert.match(worker, /if \(workspaceAIGateway\.settings\.billingMode === "rexnora_credits"\)/);
  assert.doesNotMatch(worker, /settings\.billingMode === "byok"/);
  assert.match(worker, /reserve_execution_ai_generation_usage/);
  assert.match(worker, /consume_execution_ai_generation_usage/);
  assert.match(worker, /release_execution_ai_generation_usage/);
  assert.match(worker, /AIVANTA_LIVE_AI_GATEWAY_ENABLED/);
  assert.doesNotMatch(worker, /AI_WORKFLOW_CREDIT_METERING_NOT_SUPPORTED/);
  for (const [kind, nodeId, operationId] of [
    ["trigger", "manual", "start"],
    ["action", "approval", "request"],
    ["action", "ai", "generate_text"],
    ["action", "slack", "send_message"],
  ]) {
    assert.ok(route.includes('["' + kind + '", "' + nodeId + '", "' + operationId + '"]'),
      "expected the shared approval-first pilot contract to include " + nodeId + "." + operationId);
  }
});

test("Clinic payload projection is privacy-minimized and shared SQL dispatch remains atomic", () => {
  const projectionStart = migration.lastIndexOf("if request_row.industry = 'private_clinic' then");
  const clinicProjection = migration.slice(
    projectionStart,
    migration.indexOf("else\n    request_payload :=", projectionStart),
  );
  assert.ok(clinicProjection.length > 0);
  for (const field of ["requestType", "requestedService", "preferredAppointmentAt"]) {
    assert.match(clinicProjection, new RegExp("'" + field + "'"));
  }
  for (const forbidden of ["customerName", "email", "phone", "consentText", "symptoms", "diagnosis", "medication", "clinicalNotes", "urgency", "serviceArea", "requestSummary"]) {
    assert.doesNotMatch(clinicProjection, new RegExp("'" + forbidden + "'"));
  }
  assert.match(migration, /public\.dispatch_workflow_execution\(/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /grant execute on function public\.dispatch_business_request_workflow[^;]*to service_role/);
  assert.match(migration, /dispatch_home_services_request_workflow/);
});

test("Clinic intake stays strict and does not accept clinical free text", () => {
  assert.match(schema, /const privateClinicRequestSchema = z\.object/);
  assert.match(schema, /requestedService: z\.enum\(\["dental", "medspa", "physiotherapy", "general_appointment"\]\)/);
  assert.match(schema, /\}\)\.strict\(\)\.superRefine/);
  assert.match(schema, /no generic notes\/raw-payload field/);
});

test("Dashboard provides an inactive Private Clinic starter and an internal-only safety boundary", () => {
  assert.match(dashboard, /createPrivateClinicStarter/);
  assert.match(dashboard, /status: "draft"/);
  assert.match(dashboard, /Private Clinics — Request Intake & Staff Review/);
  assert.match(dashboard, /Do not diagnose, prescribe, triage/);
  assert.match(dashboard, /nodeId: "ai", operationId: "generate_text"/);
  assert.doesNotMatch(dashboard, /model: "gemini-/);
  assert.match(dashboard, /No clinical assessment, patient contact or booking confirmation/);
});

test("Business Requests inbox supports clinic staff approval without patient-facing actions", () => {
  assert.match(inbox, /request\.industry === "private_clinic" \? "Queue staff approval"/);
  assert.match(inbox, /it does not contact patients, perform clinical assessment or confirm appointments/);
  assert.match(inbox, /No patient contact, clinical assessment or booking confirmation is enabled/);
});


test("Private Clinic safe tests cannot call provider or patient-facing operations", () => {
  assert.match(route, /workflowStatus !== "active"/);
  assert.match(route, /AIVANTA_LIVE_EXECUTION_ENABLED !== "true"/);
  assert.match(migration, /requestType/);
  const projectionStart = migration.lastIndexOf("if request_row.industry = 'private_clinic' then");
  const projectionEnd = migration.indexOf("else\n    request_payload :=", projectionStart);
  const clinicProjection = migration.slice(projectionStart, projectionEnd);
  assert.ok(clinicProjection.length > 0, "the Private Clinic projection branch must be present");
  assert.doesNotMatch(clinicProjection, /'customerName'\s*,\s*request_row\.customer_name/);
  assert.doesNotMatch(clinicProjection, /'email'\s*,\s*request_row\.email/);
  assert.doesNotMatch(clinicProjection, /'phone'\s*,\s*request_row\.phone/);
  assert.match(inbox, /selectedWorkflowForRequest\(request\.id\)\?\.status\.toLowerCase\(\) !== "active"/);
  assert.match(inbox, /Activate before live use/);
  assert.match(runner, /if \(args\.dryRun\)[\s\S]*?provider and other action code is never called/);
});
