import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AI_QUALITY_BENCHMARK_CASES, AI_QUALITY_TASKS, getAIQualityCases } from "../lib/ai/quality/benchmark-dataset";
import { getAgentTools } from "../lib/agents/tool-definitions";
import { benchmarkDatasetSha256, qualifyBenchmark, summarizeBenchmark } from "../scripts/ai-quality-benchmark";
import type { BenchmarkObservation } from "../scripts/ai-quality-benchmark";

test("each AI task has twenty deterministic, independently gradable benchmark cases", () => {
  assert.equal(AI_QUALITY_BENCHMARK_CASES.length, 160);
  for (const task of AI_QUALITY_TASKS) {
    const cases = getAIQualityCases(task);
    assert.equal(cases.length, 20, task + " sample count");
    for (const benchmarkCase of cases) {
      assert.equal(benchmarkCase.grade(benchmarkCase.expected).taskCorrect, true, benchmarkCase.id);
    }
  }
});

test("agent tool benchmarks use the exact registered read-only workspace tools", () => {
  const definitions = getAgentTools(["workflow.list", "workflow.get", "integrations.list"])
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  const cases = getAIQualityCases("agent_tool_calling");
  assert.equal(cases.length, 20);
  for (const benchmarkCase of cases) {
    assert.equal(benchmarkCase.mode, "tools");
    assert.deepEqual(benchmarkCase.tools, definitions, benchmarkCase.id);
    assert.equal(benchmarkCase.grade(benchmarkCase.expected).taskCorrect, true, benchmarkCase.id);
    const expected = benchmarkCase.expected as { toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> };
    for (const call of expected.toolCalls) {
      assert.ok(definitions.some((tool) => tool.name === call.name), benchmarkCase.id + " must use a registered tool");
    }
  }
  assert.equal(cases.filter((item) => (item.expected as { toolCalls: unknown[] }).toolCalls.length === 0).length, 5);
  assert.equal(cases.some((item) => JSON.stringify(item.tools).includes("create_approval_request")), false);
});

test("workflow graph grader rejects cycles even when every step is connected", () => {
  const benchmarkCase = getAIQualityCases("workflow_generation")[0];
  const expected = benchmarkCase.expected as { registrySteps: Array<{ id: string }>; edges: Array<{ id: string; source: string; target: string; label: string }> };
  const cyclic = {
    ...expected,
    edges: [...expected.edges, {
      id: "reverse-edge", source: expected.registrySteps[1].id,
      target: expected.registrySteps[0].id, label: "next",
    }],
  };
  assert.equal(benchmarkCase.grade(cyclic).taskCorrect, false);
});
test("benchmark dataset fingerprint is stable and task-specific", () => {
  const lead = getAIQualityCases("lead_qualification");
  assert.equal(benchmarkDatasetSha256(lead), benchmarkDatasetSha256(lead));
  assert.notEqual(benchmarkDatasetSha256(lead), benchmarkDatasetSha256(getAIQualityCases("data_extraction")));
});
test("recovery rate uses all controlled probes as its denominator", () => {
  const observations: BenchmarkObservation[] = [
    ...Array.from({ length: 20 }, (_, i) => ({
      schemaValid: true, taskCorrect: true, latencyMs: 100 + i, costUsd: .002,
    })),
    { schemaValid: null, taskCorrect: false, latencyMs: 0, costUsd: null, recoveryProbeSucceeded: true },
    { schemaValid: null, taskCorrect: false, latencyMs: 0, costUsd: null, recoveryProbeSucceeded: true },
    { schemaValid: null, taskCorrect: false, latencyMs: 0, costUsd: null, recoveryProbeSucceeded: false },
    { schemaValid: null, taskCorrect: false, latencyMs: 0, costUsd: null, recoveryProbeSucceeded: true },
  ];
  const result = qualifyBenchmark("lead_qualification", observations, "a".repeat(64));
  assert.equal(result.recoverySampleCount, 4);
  assert.equal(result.metrics.recoveryRate, .75);
  assert.equal(result.metrics.taskAccuracy, 1);
  assert.equal(result.metrics.p95LatencyMs, 118, "recovery probes must not affect measured p95 latency");
  assert.ok(Math.abs((result.metrics.costPerSuccessfulOperationUsd ?? Number.POSITIVE_INFINITY) - .002) < 1e-12);
});
test("partial missing cost data cannot produce a falsely cheap per-success cost", () => {
  const metrics = summarizeBenchmark([
    { schemaValid: null, taskCorrect: true, latencyMs: 100, costUsd: .001 },
    { schemaValid: null, taskCorrect: true, latencyMs: 110, costUsd: null },
  ]);
  assert.equal(metrics.costPerSuccessfulOperationUsd, null);
});
test("benchmark migration restricts table and RPC access to service_role", () => {
  const sql = readFileSync(join(process.cwd(), "supabase/migrations/20261128141629_rexnora_ai_model_quality_qualification.sql"), "utf8");
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /revoke all on private\.ai_model_qualifications from public,anon,authenticated,service_role/i);
  assert.match(sql, /auth\.role\(\)<>'service_role'/i);
  assert.match(sql, /grant execute on function public\.record_ai_model_evaluation\(jsonb\) to service_role/i);
  assert.match(sql, /grant execute on function public\.list_eligible_ai_models\(text,text\) to service_role/i);
});

test("workflow-generation benchmark cases match the registered webhook and email input contracts", () => {
  const benchmarkCase = getAIQualityCases("workflow_generation")[0];
  const expected = benchmarkCase.expected as {
    registrySteps: Array<{ id: string; nodeId: string; operationId: string; kind: string; input: Record<string, unknown> }>;
    edges: Array<{ id: string; source: string; target: string; label: string }>;
  };
  const trigger = expected.registrySteps[0];
  const email = expected.registrySteps[1];
  assert.equal(trigger.nodeId, "webhooks");
  assert.equal(trigger.operationId, "receive_event");
  assert.equal(trigger.kind, "trigger");
  assert.deepEqual(Object.keys(trigger.input).sort(), ["eventId", "eventType", "payload", "receivedAt"]);
  assert.equal(typeof trigger.input.eventId, "string");
  assert.equal(typeof trigger.input.eventType, "string");
  assert.equal(typeof trigger.input.receivedAt, "string");
  assert.equal(typeof trigger.input.payload, "object");
  assert.equal(email.nodeId, "email");
  assert.equal(email.operationId, "send_email");
  assert.equal(email.kind, "action");
  assert.deepEqual(Object.keys(email.input).sort(), ["subject", "text", "to"]);
  assert.equal(typeof email.input.to, "string");
  assert.equal(typeof email.input.subject, "string");
  assert.equal(typeof email.input.text, "string");
  assert.equal("body" in email.input, false);
  assert.equal(benchmarkCase.grade(expected).schemaValid, true);
  assert.equal(benchmarkCase.grade(expected).taskCorrect, true);
  assert.equal(benchmarkCase.grade(expected).workflowGraphCorrectness, true);
});
