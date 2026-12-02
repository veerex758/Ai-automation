import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("mock test surface cannot dispatch or activate live workflows", () => {
  const panel = read("../app/dashboard/workflows/[workflowId]/safe-mock-test-panel.tsx");
  assert.doesNotMatch(panel, /\/dispatch|runLive|workflow\/activate/);
  assert.match(panel, /mode: "dry_run"/);
  assert.match(panel, /data\.sideEffectsPerformed !== false/);
  assert.match(panel, /data\.result\?\.sideEffectsPerformed !== false/);
  assert.match(panel, /data\.persisted !== true/);
  const livePanel = read("../app/dashboard/workflows/[workflowId]/run-test-panel.tsx");
  assert.match(livePanel, /window\.confirm/);
  assert.match(livePanel, /workflowStatus !== "active"/);
  assert.match(livePanel, /\/dispatch/);
});

test("connected checks use only registered credential probes, including Google read-only connections", () => {
  const panel = read("../app/dashboard/workflows/[workflowId]/safe-mock-test-panel.tsx");
  assert.match(panel, /\/api\/integrations\/workspace\/test/);
  assert.match(panel, /\/api\/integrations\/workspace\/resend\/test/);
  assert.match(panel, /\/api\/integrations\/google\/connections/);
  assert.match(panel, /Rexnora has no registered read-only credential check/);
  assert.match(panel, /node\.type === "trigger" \|\| node\.type === "action"/);
  assert.doesNotMatch(panel, /READ_ONLY_TEST_PROVIDERS[\s\S]{0,100}["']http["']/);
});

test("registry dry-run evaluates deterministic conditions and skips provider handlers", () => {
  const runner = read("../nodes/workflow-runner.ts");
  const dryRunStart = runner.indexOf("if (args.dryRun) {");
  const liveAuthorization = runner.indexOf("args.context.authorizeOperation");
  assert.ok(dryRunStart >= 0);
  assert.ok(liveAuthorization > dryRunStart);
  assert.match(runner, /step\.nodeId === "if" && step\.operationId === "evaluate"/);
  assert.match(runner, /step\.nodeId === "switch" && step\.operationId === "select_route"/);
});

test("dry-run endpoint persists a report and returns a fail-closed side-effect flag", () => {
  const route = read("../app/api/workflows/[workflowId]/runs/route.ts");
  assert.match(route, /dryRun:\s*true/);
  assert.match(route, /record_workflow_dry_run/);
  assert.match(route, /persisted:\s*true/);
  assert.match(route, /sideEffectsPerformed:\s*false/);
  assert.match(route, /p_metadata:\s*\{\s*workflow_id:\s*workflow\.id,\s*mode:\s*"dry_run"/);
});
