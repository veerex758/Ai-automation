import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import failureExplanations from "../lib/workflows/failure-explanations.cjs";
import { createDraftSavePayload } from "../lib/workflows/conversational-builder.cjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const generationRoute = read("../app/api/ai/generate-workflow/route.ts");
const assistantPage = read("../app/dashboard/ai-assistant/page.tsx");
const connectionsPage = read("../app/dashboard/connections/page.tsx");
const activityRoute = read("../app/api/activity/route.ts");
const activityDetailRoute = read("../app/api/activity/[runId]/route.ts");

test("semantic clarification is bounded, inactive, and returned before credit consumption", () => {
  assert.match(generationRoute, /validateWorkflowPlannerEnvelope/);
  assert.match(generationRoute, /result\.status === "needs_clarification"/);
  assert.match(generationRoute, /questions\.length < 1 \|\| questions\.length > 3/);
  assert.match(generationRoute, /saved: false/);
  assert.match(generationRoute, /executed: false/);
  assert.match(generationRoute, /rexnoraCreditCharged: false/);
  const clarification = generationRoute.indexOf('result.status === "needs_clarification"');
  const consume = generationRoute.indexOf("consume_ai_generation_usage");
  assert.ok(clarification >= 0 && consume > clarification,
    "clarification must return before the generation-credit consumption RPC");
  assert.match(assistantPage, /generated\.status === "needs_clarification"/);
  assert.match(assistantPage, /No Rexnora generation credit was consumed for this clarification turn/);
  assert.match(assistantPage, /Rexnora clarification/);
});

test("AI builder stores generated workflows only after explicit draft-save action", () => {
  assert.match(assistantPage, /async function persistDraft/);
  const savePayload = createDraftSavePayload({
    name: "Acceptance draft",
    description: "Test workflow",
    definition: { version: 1, nodes: [] },
    registrySteps: [{ id: "step-1", nodeId: "manual", operationId: "trigger", kind: "trigger", input: {} }],
  });
  assert.equal(savePayload.status, "draft");
  assert.deepEqual(savePayload.registrySteps, [{ id: "step-1", nodeId: "manual", operationId: "trigger", kind: "trigger", input: {} }]);
  assert.match(assistantPage, /async function saveDraft\(\)/);
  assert.match(assistantPage, /const workflowId = await persistDraft\(\);/);
  assert.match(assistantPage, /function saveDraftAndConnect/);
  assert.match(assistantPage, /Save draft & edit workflow/);
  assert.match(assistantPage, /Save draft & connect/);
  assert.match(assistantPage, /Draft generated in memory\. It has not been saved, activated or executed\./);
  assert.doesNotMatch(assistantPage, /fetch\(["']\/api\/workflows\/[^"']+\/activate/);
});

test("missing Google integrations preserve the saved workflow return target", () => {
  assert.match(assistantPage, /googleProduct/);
  assert.match(assistantPage, /workflowId, node: item\.nodeId/);
  assert.match(connectionsPage, /params\.get\("workflowId"\)/);
  assert.match(connectionsPage, /params\.get\("googleProduct"\)/);
  assert.match(connectionsPage, /setFocusedGoogleProduct\(product\)/);
  assert.match(connectionsPage, /Return to your workflow/);
  assert.match(connectionsPage, /dashboard\/workflows\/\$\{workflowId\}/);
});

test("activity list and detail queries remain authenticated and workspace-scoped", () => {
  for (const route of [activityRoute, activityDetailRoute]) {
    assert.match(route, /supabase\.auth\.getUser\(\)/);
    assert.match(route, /\.eq\("workspace_id", workspace\.id\)/);
    assert.match(route, /Cache-Control/);
  }
  assert.match(activityRoute, /const limit = 50/);
  assert.match(activityRoute, /\.limit\(limit\)/);
  assert.match(activityRoute, /explainWorkflowFailure/);
  assert.doesNotMatch(activityRoute, /error_message:\s*run\.error_message/);
  assert.doesNotMatch(activityDetailRoute, /result:\s*step\.result/);
  assert.doesNotMatch(activityDetailRoute, /input:\s*step\.input/);
});

test("recognized and unknown failure messages never expose arbitrary raw provider content", () => {
  const known = failureExplanations.explainWorkflowFailure("AI_PROVIDER_TIMEOUT");
  assert.equal(known.title, "The provider is temporarily unavailable");
  const raw = "API key sk-never-render-this provider stack provider-adapter.ts:99";
  const unknown = failureExplanations.explainWorkflowFailure(raw);
  const projection = JSON.stringify(unknown);
  assert.match(unknown.title, /could not complete this run/i);
  assert.equal(projection.includes("sk-never-render-this"), false);
  assert.equal(projection.includes(raw), false);
});
