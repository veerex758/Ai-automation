import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/business-requests/route.ts", import.meta.url), "utf8");
const migration = readFileSync(new URL("../supabase/migrations/20261208235900_rexnora_shared_business_requests.sql", import.meta.url), "utf8");

test("business request API authenticates and applies workspace permissions before privileged access", () => {
  assert.match(route, /supabase\.auth\.getUser\(\)/);
  assert.match(route, /operations\.view/);
  assert.match(route, /operations\.manage/);
  assert.match(route, /getOrCreateDefaultWorkspace\(supabase\)/);
  const getRoute = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
  assert.ok(getRoute.indexOf('"operations.view"') < getRoute.indexOf("createAdminClient()"));
  const postRoute = route.slice(route.indexOf("export async function POST"));
  assert.ok(postRoute.indexOf('"operations.manage"') < postRoute.indexOf("createAdminClient()"));
});

test("business request rows are accessed only by the permission-checked server client", () => {
  assert.match(route, /import \{ createAdminClient \} from "@\/lib\/supabase\/admin"/);
  assert.equal((route.match(/supabase\.from\("workspace_business_requests"\)/g) ?? []).length, 0);
  assert.equal((route.match(/db\.from\("workspace_business_requests"\)/g) ?? []).length, 4);
});

test("every business request read is explicitly scoped to the active workspace", () => {
  assert.ok((route.match(/\.eq\("workspace_id", workspace\.id\)/g) ?? []).length >= 3);
  assert.match(route, /workspace_id: workspace\.id/);
});

test("authenticated Supabase clients cannot bypass custom-role operations permissions", () => {
  assert.match(migration, /revoke all on public\.workspace_business_requests from public, anon, authenticated/);
  assert.match(migration, /grant all on public\.workspace_business_requests to service_role/);
  assert.doesNotMatch(migration, /^\s*grant\b[^;]*\bto authenticated\b/im);
  assert.doesNotMatch(migration, /create policy workspace_business_requests_\w+\s+on public\.workspace_business_requests[^;]*to authenticated/i);
});

test("business request API validates through the single shared industry schema", () => {
  assert.match(route, /businessRequestInputSchema\.safeParse\(body\)/);
  assert.match(route, /urgency: input\.industry === "home_services" \? input\.urgency : null/);
  assert.match(route, /requested_service,urgency,service_area/);
  assert.doesNotMatch(route, /raw_enquiry|medical_notes|diagnosis|symptoms/i);
});

test("business request API bounds payload size and handles duplicate source events", () => {
  assert.match(route, /8192/);
  assert.match(route, /sourceEventId/);
  assert.match(route, /duplicate: true/);
  assert.match(route, /23505/);
});

test("authenticated intake accepts staff-entered manual requests only", () => {
  assert.match(route, /input\.source !== "manual"/);
  assert.match(route, /Future public/);
  assert.match(route, /separately verified server-side path/);
});

test("business request API never treats a requested appointment time as a booking", () => {
  assert.match(route, /preferred_appointment_at/);
  assert.match(route, /requestType/);
  assert.doesNotMatch(route, /booking_confirmed|appointment_confirmed/);
});

const lifecycleRoute = readFileSync(new URL("../app/api/business-requests/[requestId]/route.ts", import.meta.url), "utf8");
const lifecycleMigration = readFileSync(new URL("../supabase/migrations/20261210120000_rexnora_business_request_operations_lifecycle.sql", import.meta.url), "utf8");
const lifecyclePage = readFileSync(new URL("../app/dashboard/business-requests/page.tsx", import.meta.url), "utf8");

test("request lifecycle API checks workspace operations permission before privileged reads or writes", () => {
  assert.match(lifecycleRoute, /supabase\.auth\.getUser\(\)/);
  assert.match(lifecycleRoute, /"operations\.manage"/);
  assert.ok(lifecycleRoute.indexOf('"operations.manage"') < lifecycleRoute.indexOf("createAdminClient()"));
  assert.match(lifecycleRoute, /\.eq\("workspace_id", workspace\.id\)/);
  assert.match(lifecycleRoute, /update_workspace_business_request/);
  assert.match(lifecycleRoute, /p_actor_user_id: user\.id/);
});

test("request lifecycle API accepts only the four bounded operational fields", () => {
  assert.match(lifecycleRoute, /allowedKeys = \["status", "assignedTo", "followUpAt", "outcomeCode"\]/);
  assert.match(lifecycleRoute, /Follow-up time must be a valid ISO timestamp with a timezone/);
  assert.match(lifecycleRoute, /Assignee must be a valid workspace member ID or null/);
  assert.match(lifecycleRoute, /Choose an outcome available for this request's industry/);
  assert.doesNotMatch(lifecycleRoute, /customerName|consentText|requestSummary|clinicalNotes|diagnosis|symptoms/i);
});

test("Clinic lifecycle cannot claim an appointment was scheduled or booked", () => {
  assert.match(lifecycleRoute, /existing\.industry === "private_clinic" && body\.status === "scheduled"/);
  assert.match(lifecycleRoute, /Clinic appointment scheduling is not enabled/);
  assert.match(lifecycleMigration, /request_row\.industry = 'private_clinic' and v_status = 'scheduled'/);
  assert.match(lifecycleMigration, /appointment_request_received/);
  assert.match(lifecycleMigration, /staff_follow_up_required/);
  assert.doesNotMatch(lifecycleMigration, /appointment_confirmed|booking_confirmed|diagnosis|prescription|treatment_recommendation/i);
});

test("the database lifecycle RPC is service-role-only and verifies actor and assignee tenancy", () => {
  assert.match(lifecycleMigration, /auth\.role\(\) is distinct from 'service_role'/);
  assert.match(lifecycleMigration, /workspace\.owner_id = p_actor_user_id/);
  assert.match(lifecycleMigration, /member\.workspace_id = workspace\.id[\s\S]*?member\.user_id = p_actor_user_id/);
  assert.match(lifecycleMigration, /Assignee must be a member of this workspace/);
  assert.match(lifecycleMigration, /revoke all on function public\.update_workspace_business_request[^;]*from public,anon,authenticated/);
  assert.match(lifecycleMigration, /grant execute on function public\.update_workspace_business_request[^;]*to service_role/);
});

test("lifecycle changes write a privacy-minimized workspace audit event", () => {
  assert.match(lifecycleMigration, /aivanta\.allow_history_audit_write/);
  assert.match(lifecycleMigration, /'business_request\.updated'/);
  assert.match(lifecycleMigration, /'workspace_business_request'/);
  assert.match(lifecycleMigration, /'changed_fields'/);
  assert.match(lifecycleMigration, /'before'/);
  assert.match(lifecycleMigration, /'after'/);
  assert.doesNotMatch(lifecycleMigration, /customer_name|email|phone|consent_text|request_summary/);
});

test("request cards expose owner, follow-up and bounded industry-specific outcomes", () => {
  assert.match(lifecyclePage, /Assign to me/);
  assert.match(lifecyclePage, /Follow-up time/);
  assert.match(lifecyclePage, /appointment_request_received/);
  assert.match(lifecyclePage, /staff_follow_up_required/);
  assert.match(lifecyclePage, /service_completed/);
  assert.match(lifecyclePage, /Administrative tracking only/);
  assert.match(lifecyclePage, /method: "PATCH"/);
});

test("the service role has an explicit server-only grant for lifecycle audit reads", () => {
  assert.match(lifecycleMigration, /grant select on public\.audit_events to service_role/);
});

test("business request list returns a workspace-scoped, redacted lifecycle timeline", () => {
  assert.match(route, /db\.from\("audit_events"\)/);
  assert.match(route, /\.eq\("workspace_id", workspace\.id\)/);
  assert.match(route, /\.eq\("resource_type", "workspace_business_request"\)/);
  assert.match(route, /\.eq\("event_type", "business_request\.updated"\)/);
  assert.match(route, /allowedChangedFields = new Set\(\["status", "assigned_to", "follow_up_at", "outcome_code"\]\)/);
  assert.match(route, /changed_fields: changedFields/);
  assert.match(route, /actor: event\.actor_user_id === user\.id \? "you"/);
  assert.match(route, /history\.length < 3/);
  assert.match(route, /lifecycle_events: lifecycleByRequest\.get/);
  assert.doesNotMatch(route, /metadata\.before|metadata\.after/);
});


test("request inbox exposes only workspace-scoped durable execution status metadata", () => {
  assert.ok(route.includes('db.from("execution_jobs")'));
  assert.ok(route.includes('.eq("workspace_id", workspace.id)'));
  assert.ok(route.includes('.in("run_id", runIds)'));
  assert.ok(route.includes('execution_state: typeof row.workflow_run_id === "string"'));
  assert.ok(route.includes("allowedExecutionStatuses = new Set(["));
  assert.ok(route.includes("attempts: Number.isInteger(job.attempts)"));
  assert.doesNotMatch(route, /workflow_definition|lease_token|worker_id|job\.payload|execution_checkpoints/);
});
