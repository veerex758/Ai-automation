import { createHash } from "node:crypto";
import type { AITask, AIProviderAttempt } from "../lib/ai/types";
import type { AIQualityMetrics } from "../lib/ai/quality/types";
import { AI_QUALITY_BENCHMARK_VERSION, AI_QUALITY_THRESHOLDS, assessAIModelQualification } from "../lib/ai/quality/policy";
import { fingerprintAIQualityCases } from "../lib/ai/quality/benchmark-dataset";
import type { AIQualityCase } from "../lib/ai/quality/benchmark-dataset";

export type BenchmarkObservation = {
  schemaValid: boolean | null;
  taskCorrect: boolean;
  workflowGraphCorrectness?: boolean;
  toolCallAccuracy?: boolean;
  latencyMs: number;
  /** Total spend across every provider attempt for this task sample; null when any attempt cost is unknown. */
  costUsd: number | null;
  /** Set only for an explicitly injected transient-failure recovery experiment. */
  recoveryProbeSucceeded?: boolean;
};

export function benchmarkAttemptCost(
  attempt: Pick<AIProviderAttempt, "inputTokens" | "outputTokens" | "providerCostUsd">,
  pricing: { inputUsdPer1MTokens: number; outputUsdPer1MTokens: number } | null,
): number | null {
  const reportedCost = attempt.providerCostUsd;
  if (typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost >= 0) {
    return reportedCost;
  }
  const inputTokens = attempt.inputTokens;
  const outputTokens = attempt.outputTokens;
  if (
    pricing &&
    typeof inputTokens === "number" && Number.isFinite(inputTokens) && inputTokens >= 0 &&
    typeof outputTokens === "number" && Number.isFinite(outputTokens) && outputTokens >= 0 &&
    Number.isFinite(pricing.inputUsdPer1MTokens) && pricing.inputUsdPer1MTokens >= 0 &&
    Number.isFinite(pricing.outputUsdPer1MTokens) && pricing.outputUsdPer1MTokens >= 0
  ) {
    return (
      inputTokens * pricing.inputUsdPer1MTokens +
      outputTokens * pricing.outputUsdPer1MTokens
    ) / 1_000_000;
  }
  return null;
}

export function summarizeBenchmark(observations: BenchmarkObservation[]): AIQualityMetrics {
  const rate = (values: number[]): number => values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  const taskObservations = observations.filter((x) => x.recoveryProbeSucceeded === undefined);
  const sortedLatency = taskObservations.map((x) => x.latencyMs)
    .filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const p95 = sortedLatency.length
    ? sortedLatency[Math.min(sortedLatency.length - 1, Math.ceil(sortedLatency.length * 0.95) - 1)]
    : Number.POSITIVE_INFINITY;
  const successful = taskObservations.filter((x) => x.taskCorrect);
  // Failed samples can consume provider tokens too. Include every task sample's
  // spend, then divide by successful operations; unknown spend must fail closed.
  const taskCosts = taskObservations.map((x) => x.costUsd);
  const costCoverageComplete = taskObservations.length > 0 && successful.length > 0 &&
    taskCosts.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0);
  const schemaSamples = taskObservations.filter((x) => x.schemaValid !== null);
  const graphSamples = taskObservations.filter((x) => x.workflowGraphCorrectness !== undefined);
  const toolSamples = taskObservations.filter((x) => x.toolCallAccuracy !== undefined);
  const recoverySamples = observations.filter((x) => x.recoveryProbeSucceeded !== undefined);

  return {
    schemaValidRate: schemaSamples.length ? rate(schemaSamples.map((x) => Number(x.schemaValid))) : null,
    workflowGraphCorrectness: graphSamples.length ? rate(graphSamples.map((x) => Number(x.workflowGraphCorrectness))) : null,
    toolCallAccuracy: toolSamples.length ? rate(toolSamples.map((x) => Number(x.toolCallAccuracy))) : null,
    taskAccuracy: taskObservations.length ? rate(taskObservations.map((x) => Number(x.taskCorrect))) : 0,
    p95LatencyMs: p95,
    costPerSuccessfulOperationUsd: costCoverageComplete
      ? taskCosts.reduce<number>((sum, value) => sum + (value as number), 0) / successful.length
      : null,
    recoveryRate: recoverySamples.length
      ? rate(recoverySamples.map((x) => Number(x.recoveryProbeSucceeded))) : 0,
    successfulOperations: successful.length,
  };
}

export function benchmarkDatasetSha256(cases: AIQualityCase[]): string {
  return fingerprintAIQualityCases(cases);
}

export function qualifyBenchmark(
  task: AITask,
  observations: BenchmarkObservation[],
  datasetSha256 = createHash("sha256").update("unspecified-dataset").digest("hex"),
) {
  const metrics = summarizeBenchmark(observations);
  const thresholds = AI_QUALITY_THRESHOLDS[task];
  const recoverySampleCount = observations.filter((x) => x.recoveryProbeSucceeded !== undefined).length;
  return {
    metrics,
    thresholds,
    ...assessAIModelQualification(task, metrics, observations.length - recoverySampleCount, recoverySampleCount, thresholds),
    datasetSha256,
    benchmarkVersion: AI_QUALITY_BENCHMARK_VERSION,
    recoverySampleCount,
  };
}
