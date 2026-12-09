import test from "node:test";
import assert from "node:assert/strict";
import failureExplanations from "../lib/workflows/failure-explanations.cjs";

const { explainWorkflowFailure, extractFailureCode } = failureExplanations;

test("extracts known failure codes without treating arbitrary text as a code", () => {
  assert.equal(extractFailureCode("WORKSPACE_CONNECTION_REQUIRED"), "WORKSPACE_CONNECTION_REQUIRED");
  assert.equal(extractFailureCode("Provider returned AI_RATE_LIMITED: retry later"), "AI_RATE_LIMITED");
  assert.equal(extractFailureCode("a raw provider message with no classified code"), null);
  assert.equal(extractFailureCode({ code: "AI_RATE_LIMITED" }), null);
});

test("explains missing or expired application connections with a safe recovery action", () => {
  const explanation = explainWorkflowFailure("GMAIL_CONNECTION_REQUIRED");
  assert.match(explanation.title, /connection/i);
  assert.match(explanation.recommendedAction, /Connections/);
});

test("explains missing workspace operation approval", () => {
  const explanation = explainWorkflowFailure("WORKSPACE_OPERATION_NOT_APPROVED");
  assert.match(explanation.summary, /approved/);
  assert.match(explanation.recommendedAction, /owner or administrator/i);
});

test("explains temporary provider failures without claiming that retry is always safe", () => {
  const explanation = explainWorkflowFailure("AI_PROVIDER_TIMEOUT");
  assert.match(explanation.summary, /timeout/i);
  assert.match(explanation.recommendedAction, /external side effect/i);
});

test("does not expose arbitrary provider text, secrets, or stack details in fallback guidance", () => {
  const raw = "API key sk-secret-value leaked in stack at provider.ts:44";
  const explanation = explainWorkflowFailure(raw);
  assert.equal(JSON.stringify(explanation).includes("sk-secret-value"), false);
  assert.equal(JSON.stringify(explanation).includes(raw), false);
  assert.match(explanation.title, /could not complete/i);
});
