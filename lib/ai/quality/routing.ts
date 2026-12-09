import type { AITask, AIProviderId } from "../types";
import type { AIRoute } from "../router";
import type { AIModelQualityStore, AIModelQualification } from "./types";
import { AI_QUALITY_BENCHMARK_VERSION, AI_QUALITY_THRESHOLDS, assessAIModelQualification } from "./policy";
import { fingerprintAIQualityCases, getAIQualityCases } from "./benchmark-dataset";

const MAX_QUALIFICATION_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

function qualified(
  rows: AIModelQualification[],
  provider: string,
  model: string,
  task: AITask,
  expectedDatasetSha256: string,
  now = Date.now(),
): AIModelQualification | null {
  const row = rows.find((value) => value.provider === provider && value.model === model &&
    value.task === task && value.benchmarkVersion === AI_QUALITY_BENCHMARK_VERSION && value.eligible);
  if (!row || row.datasetSha256 !== expectedDatasetSha256 ||
      !Number.isSafeInteger(row.sampleCount) || !Number.isSafeInteger(row.recoverySampleCount)) return null;
  const evaluatedAt = Date.parse(row.evaluatedAt);
  if (!Number.isFinite(evaluatedAt) || evaluatedAt > now + MAX_FUTURE_CLOCK_SKEW_MS ||
      now - evaluatedAt > MAX_QUALIFICATION_AGE_MS) return null;
  return assessAIModelQualification(
    task, row.metrics, row.sampleCount, row.recoverySampleCount, AI_QUALITY_THRESHOLDS[task],
  ).eligible ? row : null;
}

function qualityScore(row: AIModelQualification, task: AITask): number {
  const threshold = AI_QUALITY_THRESHOLDS[task];
  const metrics = row.metrics;
  const values = [
    metrics.taskAccuracy,
    metrics.recoveryRate,
    1 - Math.min(1, metrics.p95LatencyMs / threshold.maximumP95LatencyMs),
    1 - Math.min(1, (metrics.costPerSuccessfulOperationUsd ?? Number.POSITIVE_INFINITY) /
      threshold.maximumCostPerSuccessfulOperationUsd),
  ];
  if (threshold.minimumSchemaValidRate !== undefined) values.push(metrics.schemaValidRate ?? 0);
  if (threshold.minimumWorkflowGraphCorrectness !== undefined) values.push(metrics.workflowGraphCorrectness ?? 0);
  if (threshold.minimumToolCallAccuracy !== undefined) values.push(metrics.toolCallAccuracy ?? 0);
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Only exact-task, exact-dataset, fresh qualifications can enable alternatives.
 * If the configured primary is unavailable or there are no valid qualifications,
 * compatibility mode retains only the configured primary (without fallbacks).
 */
export async function applyQualityAwareRouting(
  routes: AIRoute[],
  task: AITask,
  store: AIModelQualityStore,
  requirePrimary = false,
  configuredPrimaryProvider?: AIProviderId,
): Promise<AIRoute[]> {
  if (!routes.length) return [];
  // Schema repair is a mandatory sub-stage of workflow generation, not an
  // independently qualified product capability. The workflow-generation
  // benchmark executes the planner, schema completion when needed, and final
  // registered-step validation, so the exact same qualification governs both
  // stages. This prevents a successful Groq/Cloudflare fallback from sending
  // its required repair request back to an unqualified configured primary.
  const qualificationTask: AITask = task === "workflow_schema_repair"
    ? "workflow_generation"
    : task;
  const primaryId = configuredPrimaryProvider ?? routes[0].provider.id;
  const configuredPrimary = routes.find((route) => route.provider.id === primaryId);
  const compatibilityRoute = configuredPrimary ? [{ ...configuredPrimary, fallbackModels: [] }] : [];
  let rows: AIModelQualification[];
  try {
    rows = await store.listEligibleModels(qualificationTask, AI_QUALITY_BENCHMARK_VERSION);
  } catch {
    return requirePrimary ? [] : compatibilityRoute;
  }

  const datasetSha256 = fingerprintAIQualityCases(getAIQualityCases(qualificationTask));
  const primaryQualification = configuredPrimary
    ? qualified(rows, configuredPrimary.provider.id, configuredPrimary.primaryModel, qualificationTask, datasetSha256)
    : null;
  // A request may explicitly exclude the workspace's configured primary
  // (for example, a provider outage). In that case, do not require a
  // qualification for a provider that is not in this request's route plan;
  // still require exact-task qualification for every provider we can use.
  if (requirePrimary && configuredPrimary && !primaryQualification) return [];

  const candidates = routes.flatMap((route) => {
    const qualifiedModels = [route.primaryModel, ...route.fallbackModels]
      .map((model) => ({
        model,
        qualification: qualified(rows, route.provider.id, model, qualificationTask, datasetSha256),
      }))
      .filter((item): item is { model: string; qualification: AIModelQualification } =>
        item.qualification !== null);
    qualifiedModels.sort((a, b) =>
      qualityScore(b.qualification, qualificationTask) - qualityScore(a.qualification, qualificationTask));
    if (!qualifiedModels.length) return [];
    return [{
      route,
      models: qualifiedModels,
      score: qualityScore(qualifiedModels[0].qualification, qualificationTask),
    }];
  });

  if (!candidates.length) return requirePrimary ? [] : compatibilityRoute;

  candidates.sort((a, b) => b.score - a.score);
  return candidates.map(({ route, models }) => ({
    ...route,
    primaryModel: models[0].model,
    fallbackModels: models.slice(1).map((item) => item.model),
    selectedFallbackModel: models[0].model !== route.primaryModel,
  }));
}
