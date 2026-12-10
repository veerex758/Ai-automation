import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(new URL("../supabase/migrations/20261209120000_rexnora_workflow_run_decisions.sql", import.meta.url), "utf8");
const inboxRoute = readFileSync(new URL("../app/api/workflow-decisions/route.ts", import.meta.url), "utf8");
const resolveRoute = readFileSync(new URL("../app/api/workflow-decisions/[decisionId]/route.ts", import.meta.url), "utf8");
const worker = readFileSync(new URL("../lib/workflows/durable-worker.ts", import.meta.url), "utf8");
const runner = readFileSync(new URL("../nodes/workflow-runner.ts", import.meta.url), "utf8");
const approvalNode = readFileSync(new URL("../nodes/approval.ts", import.meta.url), "utf8");
const validator = readFileSync(new URL("../nodes/validate-steps.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/dashboard/decisions/page.tsx", import.meta.url), "utf8");
const sidebar = readFileSync(new URL("../app/dashboard/dashboard-sidebar.tsx", import.meta.url), "utf8");

test("decision storage is an additive extension of workflow runs and existing execution jobs", () => {
  assert.match(migration, /create table if not exists public\.workflow_run_decisions/);
  assert.match(migration, /references public\.workflow_runs\(id, workspace_id, workflow_id, workflow_version\)/);
  assert.match(migration, /references public\.execution_jobs\(id, workspace_id, workflow_id, run_id, workflow_version\)/);
  assert.doesNotMatch(migration, /create table if not exists public\.(approval_jobs|decision_queue|workflow_approval_queue)/);
  assert.doesNotMatch(migration, /create table if not exists public\.workflow_execution_jobs/);
});

test("direct authenticated decision-table access is revoked and service RPCs are guarded", () => {
  assert.match(migration, /alter table public\.workflow_run_decisions enable row level security/);
  assert.match(migration, /revoke all on public\.workflow_run_decisions from public, anon, authenticated/);
  assert.match(migration, /grant select on public\.workflow_run_decisions to service_role/);
  for (const fn of ["create_workflow_run_decision", "resolve_workflow_run_decision", "expire_due_workflow_run_decisions"]) {
    assert.match(migration, new RegExp("revoke all on function public\\." + fn + "\\("));
    assert.match(migration, new RegExp("grant execute on function public\\." + fn + "\\("));
  }
});

test("decision creation verifies the durable worker lease and saved workflow step", () => {
  assert.match(migration, /j\.status = 'running'/);
  assert.match(migration, /j\.lease_token = p_lease_token/);
  assert.match(migration, /j\.lease_until > now\(\)/);
  assert.match(migration, /step ->> 'nodeId' = 'approval'/);
  assert.match(migration, /step ->> 'operationId' = 'request'/);
  assert.match(migration, /unique\(job_id, step_id\)/);
});

test("resolution updates the existing checkpoint and wakes only its existing waiting job", () => {
  assert.match(migration, /update public\.execution_checkpoints c[\s\S]*?status = 'succeeded'[\s\S]*?decisionId/);
  assert.match(migration, /update public\.execution_jobs j[\s\S]*?j\.status = 'waiting'/);
  assert.match(migration, /available_at = now\(\)/);
  assert.doesNotMatch(migration, /insert into public\.execution_jobs/);
});

test("expiry and cancellation invalidate the checkpoint without reviving cancelled jobs", () => {
  assert.match(migration, /expire_due_workflow_run_decisions/);
  assert.match(migration, /j\.status in \('succeeded','dead_letter','cancelled'\)/);
  assert.match(migration, /j\.cancel_requested_at is not null/);
  assert.match(migration, /'invalidated'/);
  assert.match(migration, /and j\.status = 'waiting'/);
});

test("the durable live worker explicitly permits idempotent approval operations", () => {
  assert.match(worker, /"approval\.request"/);
  assert.match(worker, /create_workflow_run_decision/);
  assert.match(worker, /expire_due_workflow_run_decisions/);
});

test("approval operation pauses through the checkpoint-aware workflow runner", () => {
  assert.match(approvalNode, /workflowDecisions\.request/);
  assert.match(approvalNode, /status: decision\.status/);
  assert.match(approvalNode, /status: z\.enum\(\["pending", "approved", "rejected", "expired", "invalidated"\]\)/);
  assert.match(runner, /status === "pending"/);
  assert.match(runner, /WORKFLOW_APPROVAL_REJECTED/);
  assert.match(runner, /WORKFLOW_APPROVAL_EXPIRED/);
  assert.match(runner, /WORKFLOW_APPROVAL_INVALIDATED/);
  assert.match(runner, /completedStepIds\.has\(step\.id\)/);
  assert.match(worker, /create_workflow_run_decision/);
  assert.match(worker, /expire_due_workflow_run_decisions/);
});

test("approval steps are forbidden inside loops", () => {
  assert.match(validator, /\["wait", "approval"\]/);
});

test("decision inbox requires operations.view and the resolver requires operations.manage", () => {
  assert.match(inboxRoute, /"operations\.view"/);
  assert.match(inboxRoute, /createAdminClient\(\)/);
  assert.match(inboxRoute, /\.eq\("workspace_id", workspace\.id\)/);
  assert.match(resolveRoute, /"operations\.manage"/);
  assert.match(resolveRoute, /createAdminClient\(\)/);
  assert.match(resolveRoute, /\.eq\("workspace_id", workspace\.id\)/);
  assert.match(resolveRoute, /resolve_workflow_run_decision/);
});

test("decision cards include workspace-scoped, privacy-minimized business request context", () => {
  const requestQuery = inboxRoute.match(/db\\.from\\("workspace_business_requests"\\)[\\s\\S]*?\\.in\\("workflow_run_id", runIds\\)/);
  assert.ok(requestQuery, "decision inbox must load linked business requests");
  const projection = requestQuery[0].match(/\\.select\\("([^"]+)"\\)/);
  assert.ok(projection, "linked business request query must use an explicit field projection");
  assert.equal(
    projection[1],
    "id,workflow_run_id,industry,request_type,requested_service,urgency,service_area,preferred_appointment_at",
  );
  assert.match(requestQuery[0], /\\.eq\\("workspace_id", workspace\\.id\\)/);
  assert.match(inboxRoute, /workflow_name: workflowNames\\.get/);
  assert.match(inboxRoute, /business_request: requestByRun\\.get/);
  assert.match(page, /decision\\.business_request/);
  assert.match(page, /PRIVATE CLINIC · ADMINISTRATIVE REQUEST/);
  assert.match(page, /not an available slot or a confirmed booking/);
  assert.doesNotMatch(page, /business_request\\.(customer_name|email|phone|consent_text|request_summary)/);
});

test("the decision inbox makes resume consequences explicit and requires an intentional confirmation", () => {
  assert.match(sidebar, /href: "\/dashboard\/decisions"/);
  assert.match(page, /activePage="decisions"/);
  assert.match(page, /may execute/);
  assert.match(page, /window\.confirm\(message\)/);
  assert.match(page, /operations\.manage/);
  assert.match(page, /Approve and resume/);
  assert.match(page, /Reject/);
  assert.doesNotMatch(page, /setInterval|setTimeout/);
});
