import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/agents/[agentId]/runs/route.ts", import.meta.url), "utf8");
const dashboard = readFileSync(new URL("../app/dashboard/agents/page.tsx", import.meta.url), "utf8");

test("agent failure responses include Rexnora and sanitized provider correlation IDs", () => {
  assert.match(route, /const requestId = randomUUID\(\)/);
  assert.match(route, /error instanceof AIProviderError \? error\.providerRequestId : undefined/);
  assert.match(route, /request_id: requestId/);
  assert.match(route, /provider_request_id: providerRequestId/);
  assert.match(route, /providerRequestId \? \{ providerRequestId \} : \{\}/);
  assert.match(route, /errorCode,/);
});

test("agent dashboard displays only safe error codes and correlation IDs", () => {
  assert.match(dashboard, /payload\.errorCode \? "Code: "/);
  assert.match(dashboard, /payload\.requestId \? "Rexnora Request ID: "/);
  assert.match(dashboard, /payload\.run_id \? "Run ID: "/);
  assert.match(dashboard, /if \(payload\.run_id\) await loadRuns\(selected\.id\)/);
  assert.match(dashboard, /payload\.providerRequestId \? "Provider ID: "/);
  assert.doesNotMatch(dashboard, /providerMessage|rawProviderResponse|apiKey/);
});


test("agent run history GET does not depend on the POST request correlation ID", () => {
  const getHandler = route.slice(route.indexOf("export async function GET"), route.indexOf("export async function POST"));
  const postHandler = route.slice(route.indexOf("export async function POST"));
  assert.match(getHandler, /const a = await auth\(\)/);
  assert.doesNotMatch(getHandler, /auth\(requestId\)/);
  assert.match(postHandler, /const requestId = randomUUID\(\);[\s\S]*const a = await auth\(requestId\)/);
});

test("unsupported read-only tool arguments fail with a safe validation explanation", () => {
  assert.match(route, /AGENT_TOOL_INVALID_ARGUMENT"\) return 422/);
  assert.match(route, /unsupported arguments for a read-only workspace tool/);
  assert.match(route, /No operation was run/);
});
