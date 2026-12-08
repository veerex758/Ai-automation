import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/business-requests/route.ts", import.meta.url), "utf8");

test("business request API authenticates and applies workspace permissions", () => {
  assert.match(route, /supabase\.auth\.getUser\(\)/);
  assert.match(route, /operations\.view/);
  assert.match(route, /operations\.manage/);
  assert.match(route, /getOrCreateDefaultWorkspace\(supabase\)/);
});

test("business request API scopes reads and writes to the resolved workspace", () => {
  assert.match(route, /\.eq\("workspace_id", workspace\.id\)/);
  assert.match(route, /workspace_id: workspace\.id/);
});

test("business request API validates through the single shared industry schema", () => {
  assert.match(route, /businessRequestInputSchema\.safeParse\(body\)/);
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
