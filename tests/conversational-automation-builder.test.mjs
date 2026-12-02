import test from "node:test";
import assert from "node:assert/strict";
import builderUtils from "../lib/workflows/conversational-builder.cjs";

const { getClarificationQuestions, analyzeDraftRequirements, assessWorkflowFeasibility, createDraftSavePayload } = builderUtils;

test("asks for a trigger/source and action when a request is too vague", () => {
  const questions = getClarificationQuestions("I want to automate my business");
  assert.ok(questions.some((item) => item.id === "trigger_source"));
  assert.ok(questions.some((item) => item.id === "desired_action"));
});

test("does not ask unnecessary clarifications when trigger and destination are clear", () => {
  const questions = getClarificationQuestions(
    "When a new website form enquiry arrives, qualify the lead and send an email through Resend.",
  );
  assert.deepEqual(questions, []);
});

test("asks where a notification should go when the channel is unspecified", () => {
  const questions = getClarificationQuestions(
    "Whenever a new website enquiry arrives, notify my sales team.",
  );
  assert.ok(questions.some((item) => item.id === "destination"));
});

test("finds failed integration connections and placeholder input values", () => {
  const result = analyzeDraftRequirements({
    registrySteps: [{
      id: "send-email", nodeId: "email", operationId: "send_email", kind: "action",
      input: { to: "recipient@example.com", subject: "New lead", text: "A lead arrived" },
    }],
    registryNodes: [{
      id: "email", name: "Email", auth: { type: "apiKey", credentialKey: "apiKey" }, triggers: [],
      actions: [{
        id: "send_email",
        inputSchema: { required: ["to", "subject", "text"], properties: { to: { title: "Recipient" }, subject: { title: "Subject" }, text: { title: "Message" } } },
      }],
    }],
    integrations: [{ provider: "resend", status: "connected", last_test_status: "failed" }],
    googleConnections: [],
    workspaceConnectionsAvailable: true,
    googleConnectionsAvailable: true,
  });
  assert.equal(result.missingConnections[0].provider, "resend");
  assert.equal(result.missingVariables.length, 1);
  assert.equal(result.missingVariables[0].field, "to");
  assert.equal(result.connectionStatusAvailable, true);
});

test("accepts verified integration connections and complete values", () => {
  const result = analyzeDraftRequirements({
    registrySteps: [{
      id: "send-email", nodeId: "email", operationId: "send_email", kind: "action",
      input: { to: "agency@acme.io", subject: "New lead", text: "A lead arrived" },
    }],
    registryNodes: [{
      id: "email", name: "Email", auth: { type: "apiKey" }, triggers: [],
      actions: [{
        id: "send_email",
        inputSchema: { required: ["to", "subject", "text"], properties: { to: {}, subject: {}, text: {} } },
      }],
    }],
    integrations: [{ provider: "resend", status: "connected", last_test_status: "passed" }],
    googleConnections: [],
    workspaceConnectionsAvailable: true,
    googleConnectionsAvailable: true,
  });
  assert.deepEqual(result.missingConnections, []);
  assert.deepEqual(result.missingVariables, []);
});

test("draft persistence payload always uses draft status", () => {
  const payload = createDraftSavePayload({
    name: "Lead follow-up",
    description: "Qualify new website leads.",
    definition: { version: 1, nodes: [{ id: "start", type: "trigger" }], edges: [] },
    registrySteps: [{ id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {} }],
  });
  assert.equal(payload.status, "draft");
  assert.equal(payload.name, "Lead follow-up");
  assert.ok(payload.definition);
  assert.ok(payload.registrySteps);
});


test("maps registered Google Sheets node IDs to the matching verified product connection", () => {
  const result = analyzeDraftRequirements({
    registrySteps: [{
      id: "read-sheet", nodeId: "google_sheets", operationId: "get_values", kind: "action",
      input: {},
    }],
    registryNodes: [{
      id: "google_sheets", name: "Google Sheets", auth: { type: "oauth2" }, triggers: [],
      actions: [{ id: "get_values", inputSchema: { required: [], properties: {} } }],
    }],
    integrations: [],
    googleConnections: [{ product: "sheets", status: "connected", last_test_status: "passed" }],
    workspaceConnectionsAvailable: true,
    googleConnectionsAvailable: true,
  });
  assert.deepEqual(result.missingConnections, []);
  assert.equal(result.connectionStatusAvailable, true);
});

test("routes an unverified Google Sheets node to the correct product connection", () => {
  const result = analyzeDraftRequirements({
    registrySteps: [{
      id: "read-sheet", nodeId: "google_sheets", operationId: "get_values", kind: "action",
      input: {},
    }],
    registryNodes: [{
      id: "google_sheets", name: "Google Sheets", auth: { type: "oauth2" }, triggers: [],
      actions: [{ id: "get_values", inputSchema: { required: [], properties: {} } }],
    }],
    integrations: [],
    googleConnections: [{ product: "sheets", status: "needs_reauth", last_test_status: "failed" }],
    workspaceConnectionsAvailable: true,
    googleConnectionsAvailable: true,
  });
  assert.equal(result.missingConnections.length, 1);
  assert.equal(result.missingConnections[0].provider, "sheets");
  assert.equal(result.missingConnections[0].nodeId, "google_sheets");
});


test("accepts a normal workflow and returns its feasibility metrics", () => {
  const result = assessWorkflowFeasibility({
    steps: [
      { nodeId: "manual" },
      { nodeId: "google_sheets" },
      { nodeId: "email" },
    ],
  });
  assert.equal(result.status, "within_current_scope");
  assert.equal(result.feasible, true);
  assert.equal(result.metrics.steps, 3);
});

test("flags an over-complex workflow and recommends a smaller first release", () => {
  const result = assessWorkflowFeasibility({
    steps: [
      ...Array.from({ length: 19 }, (_, index) => ({ nodeId: index === 0 ? "manual" : "email" })),
    ],
  });
  assert.equal(result.status, "too_complex");
  assert.equal(result.feasible, false);
  assert.ok(result.reasons.length > 0);
  assert.match(result.recommendation, /one trigger, one primary action/i);
  assert.match(result.suggestedSimplification, /single most important end-to-end outcome/i);
});

test("assesses branching, looping and external app sprawl independently", () => {
  const result = assessWorkflowFeasibility({
    steps: [
      ...Array.from({ length: 7 }, () => ({ nodeId: "if" })),
      ...Array.from({ length: 3 }, () => ({ nodeId: "loop" })),
      ...["gmail", "google_sheets", "slack", "email", "hubspot", "notion", "shopify"].map((nodeId) => ({ nodeId })),
    ],
  });
  assert.equal(result.status, "too_complex");
  assert.ok(result.metrics.branches > 6);
  assert.ok(result.metrics.loops > 2);
  assert.ok(result.metrics.externalApps > 6);
});
