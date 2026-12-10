import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("../app/dashboard/business-requests/page.tsx", import.meta.url), "utf8");
const sidebar = readFileSync(new URL("../app/dashboard/dashboard-sidebar.tsx", import.meta.url), "utf8");
const api = readFileSync(new URL("../app/api/business-requests/route.ts", import.meta.url), "utf8");
const updateApi = readFileSync(new URL("../app/api/business-requests/[requestId]/route.ts", import.meta.url), "utf8");

test("business requests are reachable from workspace navigation", () => {
  assert.match(sidebar, /"business-requests"/);
  assert.match(sidebar, /href: "\/dashboard\/business-requests"/);
  assert.match(page, /activePage="business-requests"/);
});

test("shared inbox reads and creates requests through the permission-checked API", () => {
  assert.match(page, /fetch\("\/api\/business-requests\?/);
  assert.match(page, /fetch\("\/api\/business-requests"/);
  assert.match(page, /method: "POST"/);
  assert.match(page, /source: "manual"/);
  assert.match(page, /sourceEventId: submissionIdRef\.current/);
  assert.match(page, /submissionIdRef\.current = null/);
});

test("Home Services intake exposes controlled services, request types and urgency", () => {
  for (const value of ["hvac", "roofing", "plumbing", "solar"]) assert.ok(page.includes('value: "' + value + '"'));
  for (const value of ["service_request", "estimate_request", "inspection_request", "callback_request"]) assert.ok(page.includes('value: "' + value + '"'));
  assert.match(page, /form\.industry === "home_services"/);
  assert.match(page, /form\.urgency/);
  assert.match(page, /Emergency is a customer-reported flag only/);
  assert.match(page, /Customer-reported urgency/);
});

test("Clinic intake remains administrative and excludes Home Services free-text fields", () => {
  for (const value of ["dental", "medspa", "physiotherapy", "general_appointment"]) assert.ok(page.includes('value: "' + value + '"'));
  assert.match(page, /form\.industry === "private_clinic"/);
  assert.match(page, /Administrative intake only/);
  assert.match(page, /symptoms, diagnoses, medication, treatment notes/);
  assert.match(page, /request\.industry === "home_services" && request\.request_summary/);
});

test("business request API returns the consent evidence required by the inbox", () => {
  assert.match(api, /consent_status,consent_at,consent_text,requested_service/);
  assert.match(page, /Recorded consent:/);
});

test("recorded consent wording and timestamp are visible in the shared request record", () => {
  assert.match(page, /consent_at: string \| null/);
  assert.match(page, /consent_text: string \| null/);
  assert.match(page, /Recorded consent:/);
  assert.match(page, /consent_at \? " · " \+ formatDate/);
});

test("Clinic appointment preferences are explicitly not confirmations", () => {
  assert.match(page, /Preferred appointment time \(request only\)/);
  assert.match(page, /not an available slot or confirmed booking/);
  assert.match(page, /preferredAppointmentAt/);
});

test("request inbox combines guarded workflow dispatch with bounded lifecycle updates", () => {
  assert.doesNotMatch(page, /method: "DELETE"|send_email|send_whatsapp/i);
  assert.match(page, /method: "PATCH"/);
  assert.match(page, /updateBusinessRequest\(request, \{ assignedTo:/);
  assert.match(page, /updateBusinessRequest\(request, \{ followUpAt:/);
  assert.match(page, /updateBusinessRequest\(request, \{ outcomeCode:/);
  assert.match(updateApi, /"operations\.manage"/);
  assert.match(updateApi, /allowedKeys = \["status", "assignedTo", "followUpAt", "outcomeCode"\]/);
  assert.match(page, /dispatchBusinessRequest\(request, "dry_run"\)/);
  assert.match(page, /dispatchBusinessRequest\(request, "live"\)/);
  assert.match(page, /Queue live approval/);
  assert.match(page, /approval step/);
  assert.match(page, /workflow_run_id/);
});

test("requests remain workspace-scoped in the rendered view and are paginated", () => {
  assert.match(page, /Workspace scoped/);
  assert.match(page, /Load more requests/);
  assert.match(page, /offset: String\(offset\)/);
});


test("business request cards show the durable run state and link to safe run diagnostics", () => {
  assert.ok(page.includes("execution_state: BusinessRequestExecution | null"));
  assert.ok(page.includes("function executionStatusLabel"));
  assert.ok(page.includes("Retry scheduled"));
  assert.ok(page.includes("Paused / waiting"));
  assert.ok(page.includes("Stopped after retry limit"));
  assert.ok(page.includes("View run details"));
  assert.ok(page.includes('href={"/dashboard/activity/" + encodeURIComponent(request.workflow_run_id)}'));
});
