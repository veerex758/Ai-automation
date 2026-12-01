import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRegistrySteps } from "../lib/workflows/build-registry-steps";
import { validateRegisteredSteps } from "../nodes/validate-steps";
import { executeRegisteredWorkflow } from "../nodes/workflow-runner";
import mockTest from "../lib/workflows/mock-test.cjs";
import { buildDryRunExecutionReport } from "../lib/workflows/dry-run-report";

const { createMockLeadInput } = mockTest;

function definition() {
  return {
    nodes: [
      { id: "trigger-1", type: "trigger" as const, title: "Manual lead intake", settings: {}, registryNodeId: "manual", registryOperationId: "start", registryInput: {} },
      { id: "condition-1", type: "condition" as const, title: "Lead is qualified", settings: { field: "status", operator: "equals", value: "qualified" } },
      { id: "email-1", type: "action" as const, title: "Notify by email", settings: {}, registryNodeId: "email", registryOperationId: "send_email", registryInput: {
        to: "{{trigger-1.payload.email}}",
        subject: "Qualified lead: {{trigger-1.payload.name}}",
        text: "Contact {{trigger-1.payload.name}} at {{trigger-1.payload.phone}}",
      } },
      { id: "fallback-1", type: "action" as const, title: "Route for review", settings: {}, registryNodeId: "slack", registryOperationId: "send_message", registryInput: {
        message: "Lead needs review: {{trigger-1.payload.name}}",
      } },
    ],
    edges: [
      { id: "edge-1", source: "trigger-1", target: "condition-1", label: "next" as const },
      { id: "edge-2", source: "condition-1", target: "email-1", label: "true" as const },
      { id: "edge-3", source: "condition-1", target: "fallback-1", label: "false" as const },
    ],
  };
}

const safeContext = {
  credentials: {},
  logger: { info() {}, error() {} },
  http: {
    async request() {
      throw new Error("A dry-run must never call the provider HTTP adapter.");
    },
  },
};

test("complete mock lead automation validates, evaluates both branches, and performs no external actions", async () => {
  const graph = definition();
  const mockLead = createMockLeadInput(graph);
  const steps = buildRegistrySteps(graph);
  const checked = validateRegisteredSteps(steps);

  assert.ok(checked.steps, checked.error);
  assert.equal(checked.steps?.length, 4);

  const qualified = await executeRegisteredWorkflow({
    steps: checked.steps!,
    context: safeContext,
    dryRun: true,
    initialOutputs: { "trigger-1": { started: true, payload: mockLead } },
    completedStepIds: ["trigger-1"],
  });

  assert.equal(qualified.status, "succeeded");
  assert.equal((qualified.outputs["condition-1"] as { route: string }).route, "true");
  assert.deepEqual(qualified.steps.map((step) => step.status), ["succeeded", "simulated", "simulated", "skipped"]);
  assert.equal(qualified.steps.some((step) => step.status === "failed"), false);

  const qualifiedReport = buildDryRunExecutionReport(checked.steps!, qualified);
  assert.equal(qualifiedReport.status, "succeeded");
  assert.equal(qualifiedReport.sideEffectsPerformed, false);
  assert.deepEqual(qualifiedReport.steps.map((step) => step.title), [
    "Start manually", "Evaluate condition", "Send email", "Send webhook message",
  ]);
  assert.deepEqual(qualifiedReport.steps.map((step) => step.status), [
    "simulated", "simulated", "simulated", "skipped",
  ]);
  assert.equal(qualifiedReport.steps[1].conditionMatched, true);
  assert.match(qualifiedReport.steps[2].message, /no external action was executed/i);
  assert.match(qualifiedReport.steps[3].message, /branch was not selected/i);

  const unqualifiedLead = { ...mockLead, status: "new" };
  const unqualified = await executeRegisteredWorkflow({
    steps: checked.steps!,
    context: safeContext,
    dryRun: true,
    initialOutputs: { "trigger-1": { started: true, payload: unqualifiedLead } },
    completedStepIds: ["trigger-1"],
  });

  assert.equal(unqualified.status, "succeeded");
  assert.equal((unqualified.outputs["condition-1"] as { route: string }).route, "false");
  assert.deepEqual(unqualified.steps.map((step) => step.status), ["succeeded", "simulated", "skipped", "simulated"]);

  const unqualifiedReport = buildDryRunExecutionReport(checked.steps!, unqualified);
  assert.equal(unqualifiedReport.sideEffectsPerformed, false);
  assert.equal(unqualifiedReport.steps[1].conditionMatched, false);
  assert.deepEqual(unqualifiedReport.steps.map((step) => step.status), [
    "simulated", "simulated", "skipped", "simulated",
  ]);
  assert.match(unqualifiedReport.steps[2].message, /branch was not selected/i);
  assert.match(unqualifiedReport.steps[3].message, /no external action was executed/i);
});

test("registry validation accepts typed templates but rejects unknown or forward variables", () => {
  const steps = buildRegistrySteps(definition());
  const valid = validateRegisteredSteps(steps);
  assert.ok(valid.steps, valid.error);

  const unknown = steps.map((step) => ({ ...step, input: step.id === "email-1"
    ? { to: "{{missing.payload.email}}", subject: "Hello", text: "Body" }
    : step.input }));
  const invalid = validateRegisteredSteps(unknown);
  assert.match(invalid.error || "", /variable reference/i);

  const forward = steps.map((step) => ({ ...step, input: step.id === "condition-1"
    ? { value: "{{email-1.output}}", operator: "equals", compareTo: "x" }
    : step.input }));
  const forwardInvalid = validateRegisteredSteps(forward);
  assert.match(forwardInvalid.error || "", /variable reference/i);
});
