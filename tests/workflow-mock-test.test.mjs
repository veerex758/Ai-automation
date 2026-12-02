import test from "node:test";
import assert from "node:assert/strict";
import mockTest from "../lib/workflows/mock-test.cjs";

const { createMockLeadInput, validateWorkflowForMockTest, validateVariableReferences, buildEmailDraftPreviews } = mockTest;

const catalog = [
  { id: "manual", triggers: [{ id: "start", inputSchema: { properties: {}, required: [] } }], actions: [] },
  { id: "email", triggers: [], actions: [{ id: "send_email", inputSchema: { properties: {
    to: { type: "string", title: "Recipient" },
    subject: { type: "string", title: "Subject" },
    text: { type: "string", title: "Body" },
  }, required: ["to", "subject", "text"] } }] },
  { id: "slack", triggers: [], actions: [{ id: "send_message", inputSchema: { properties: {
    message: { type: "string", title: "Message" },
  }, required: ["message"] } }] },
];

function fixture() {
  return {
    nodes: [
      { id: "trigger-1", type: "trigger", registryNodeId: "manual", registryOperationId: "start", registryInput: {} },
      { id: "condition-1", type: "condition", settings: { field: "status", operator: "equals", value: "qualified" } },
      { id: "email-1", type: "action", registryNodeId: "email", registryOperationId: "send_email", registryInput: {
        to: "{{trigger-1.payload.email}}",
        subject: "New {{trigger-1.payload.status}} lead: {{trigger-1.payload.name}}",
        text: "Contact {{trigger-1.payload.name}} at {{trigger-1.payload.phone}}",
      } },
      { id: "fallback-1", type: "action", registryNodeId: "slack", registryOperationId: "send_message", registryInput: {
        message: "Lead needs review: {{trigger-1.payload.name}}",
      } },
    ],
    edges: [
      { id: "edge-1", source: "trigger-1", target: "condition-1", label: "next" },
      { id: "edge-2", source: "condition-1", target: "email-1", label: "true" },
      { id: "edge-3", source: "condition-1", target: "fallback-1", label: "false" },
    ],
  };
}

test("creates deterministic mock lead data and satisfies configured equality branch", () => {
  const definition = fixture();
  const mock = createMockLeadInput(definition);
  assert.equal(mock.status, "qualified");
  assert.equal(mock.email, "demo.lead@example.test");
  assert.equal(mock.name, "Rexnora Demo Lead");
});

test("preflight accepts required values backed by valid earlier trigger variables", () => {
  const definition = fixture();
  const mock = createMockLeadInput(definition);
  const issues = validateWorkflowForMockTest(definition, catalog, mock);
  assert.deepEqual(issues, []);
});

test("preflight reports missing required action fields", () => {
  const definition = fixture();
  definition.nodes[2].registryInput.subject = "";
  const issues = validateWorkflowForMockTest(definition, catalog, createMockLeadInput(definition));
  assert.ok(issues.some((issue) => issue.nodeId === "email-1" && issue.field === "subject"));
});

test("preflight rejects unknown, forward, malformed, and missing mock variables", () => {
  const definition = fixture();
  definition.nodes[2].registryInput.to = "{{unknown.payload.email}}";
  definition.nodes[2].registryInput.subject = "{{fallback-1.output.value}}";
  definition.nodes[2].registryInput.text = "{{trigger-1.payload.missingField}}";
  definition.nodes[2].registryInput.extra = "{{broken";
  definition.nodes[2].registryInput.extraOutput = "{{trigger-1.payload.nonexistent}}";
  const issues = validateVariableReferences(definition, createMockLeadInput(definition));
  assert.ok(issues.some((issue) => /unknown step/.test(issue.message)));
  assert.ok(issues.some((issue) => /upstream connected step/.test(issue.message)));
  assert.ok(issues.some((issue) => /does not provide/.test(issue.message)));
  assert.ok(issues.some((issue) => /malformed/.test(issue.message)));
});

test("renders email previews from mock data without sending", () => {
  const definition = fixture();
  const previews = buildEmailDraftPreviews(definition, createMockLeadInput(definition));
  assert.equal(previews.length, 1);
  assert.equal(previews[0].to, "demo.lead@example.test");
  assert.match(previews[0].subject, /qualified lead/);
  assert.deepEqual(previews[0].unresolved, []);
});

test("preflight rejects scheduled triggers for lead payload tests", () => {
  const definition = fixture();
  definition.nodes[0].registryNodeId = "schedule";
  definition.nodes[0].registryOperationId = "tick";
  const issues = validateWorkflowForMockTest(definition, [
    ...catalog,
    { id: "schedule", triggers: [{ id: "tick", inputSchema: { properties: {}, required: [] } }], actions: [] },
  ], createMockLeadInput(definition));
  assert.ok(issues.some((issue) => issue.field === "trigger" && /Manual or Webhook/.test(issue.message)));
});

test("preflight rejects variables that reference unknown source outputs", () => {
  const definition = fixture();
  definition.nodes[2].registryInput.subject = "{{condition-1.unknownOutput}}";
  const issues = validateWorkflowForMockTest(definition, catalog, createMockLeadInput(definition));
  assert.ok(issues.some((issue) => /does not provide output/.test(issue.message)));
});

test("preflight rejects non-numeric condition thresholds", () => {
  const definition = fixture();
  definition.nodes[1].settings = { field: "score", operator: "greater_than", value: "high" };
  const issues = validateWorkflowForMockTest(definition, catalog, createMockLeadInput(definition));
  assert.ok(issues.some((issue) => issue.field === "condition.value" && /numeric/.test(issue.message)));
});

test("mock condition values adapt to numeric and empty comparisons", () => {
  const definition = fixture();
  definition.nodes[1].settings = { field: "lead.score", operator: "greater_than", value: "80" };
  const mock = createMockLeadInput(definition);
  assert.equal(mock.lead.score, 81);
  definition.nodes[1].settings = { field: "lead.email", operator: "is_empty" };
  assert.equal(createMockLeadInput(definition).lead.email, "");
});
