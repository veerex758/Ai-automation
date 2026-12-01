import { NextResponse, type NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { getAIProviderManagerAccess } from "@/lib/ai/provider-admin";
import { buildWorkspaceAIProviderEnvironment, getWorkspaceAIProviderCredentials } from "@/lib/ai/workspace-provider-credentials";
import { AIProviderRegistry, createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { createAIGateway } from "@/lib/ai/gateway";
import { InMemoryCircuitBreakerStore, type ProviderCircuitBreakerStore } from "@/lib/ai/circuit-breaker";
import { AIProviderError } from "@/lib/ai/errors";
import { generateWorkflow, repairRegistryStepInputs } from "@/lib/workflows/ai-workflow-generator.cjs";
import { getExecutableNodeCatalog } from "@/nodes/registry";
import { validateRegisteredSteps } from "@/nodes/validate-steps";
import { validateWorkflowPlannerEnvelope, WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } from "@/lib/ai/validation/workflow-schema";
import { getAIQualityCases, getAIQualityDatasetSha256, type AIQualityCase } from "@/lib/ai/quality/benchmark-dataset";
import {
  AI_QUALITY_BENCHMARK_VERSION,
  AI_QUALITY_THRESHOLDS,
  assessAIModelQualification,
} from "@/lib/ai/quality/policy";
import { SupabaseAIModelQualityStore } from "@/lib/ai/quality/store";
import { AIProviderQualificationRunStore } from "@/lib/ai/quality/qualification-runs";
import { getQualificationSchedule, type QualificationProviderUsage } from "@/lib/ai/quality/provider-scheduler";
import type { QualificationRunRow } from "@/lib/ai/quality/qualification-runs";
import type { AIQualityMetrics } from "@/lib/ai/quality/types";
import type {
  AIProvider, AIProviderId, AIRequestContext, AIProviderAttempt,
  AITextRequest, AIStructuredRequest, AIToolRequest,
} from "@/lib/ai/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const headers = { "Cache-Control": "private, no-store" };

const providers = new Set<AIProviderId>(["gemini", "groq", "cloudflare"]);
const MODEL_PRICING: Record<string, { inputUsdPer1MTokens: number; outputUsdPer1MTokens: number; source: string }> = {
  "gemini/gemini-3.8-flash": {
    inputUsdPer1MTokens: 0.75,
    outputUsdPer1MTokens: 3.75,
    source: "Workspace AI_QUALITY_PRICING_JSON; verify against the selected Gemini billing tier before qualification",
  },
  "gemini/gemini-3.5-flash-lite": {
    inputUsdPer1MTokens: 0.30,
    outputUsdPer1MTokens: 2.50,
    source: "Google Gemini API pricing, Standard tier, checked 2026-12-01",
  },
  "groq/openai/gpt-oss-120b": {
    inputUsdPer1MTokens: 0.15,
    outputUsdPer1MTokens: 0.60,
    source: "Groq published GPT-OSS 120B pricing checked 2026-11-30",
  },
  "cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast": {
    inputUsdPer1MTokens: 0.293,
    outputUsdPer1MTokens: 2.253,
    source: "Cloudflare Workers AI published pricing checked 2026-11-30",
  },
};

const noQualificationStore = {
  async listEligibleModels() { return []; },
  async recordEvaluation() { return { eligible: false, reasons: ["benchmark_candidate_is_not_yet_qualified"] }; },
};

type SafeProviderFailure = {
  model?: string;
  status?: number;
  errorCode?: string;
  providerParam?: string;
  providerMessageCategory?: string;
  providerMessageCode?: string;
  providerReason?: string;
  providerRequestId?: string;
  stage?: string;
  requestBytes?: number;
  estimatedInputTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  retryAfterMs?: number;
  validationIssues?: Array<{ path: string; code: string }>;
};

type Observation = {
  schemaValid: boolean | null;
  taskCorrect: boolean;
  workflowGraphCorrectness?: boolean;
  latencyMs: number;
  costUsd: number | null;
  recoveryProbeSucceeded?: boolean;
  providerUsage?: {
    observedAt: string;
    inputTokens: number;
    outputTokens: number;
    requests: number;
  };
  providerAttempts?: QualificationProviderUsage[];
};

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers });
}


function costForUsage(
  provider: AIProviderId,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const price = MODEL_PRICING[provider + "/" + model];
  if (!price || !Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens) ||
      inputTokens < 0 || outputTokens < 0 || inputTokens + outputTokens === 0) return null;
  return inputTokens * price.inputUsdPer1MTokens / 1_000_000 +
    outputTokens * price.outputUsdPer1MTokens / 1_000_000;
}

type ProviderModelUsage = {
  provider: AIProviderId;
  model: string;
  inputTokens: number;
  outputTokens: number;
  reportedCostUsd: number;
  hasReportedCost: boolean;
  missingReportedCost: boolean;
};

function costForProviderAttempts(
  usage: Map<string, ProviderModelUsage>,
  fallback: { provider: AIProviderId; model: string; inputTokens: number; outputTokens: number },
): number | null {
  if (usage.size === 0) {
    return costForUsage(fallback.provider, fallback.model, fallback.inputTokens, fallback.outputTokens);
  }
  let total = 0;
  for (const entry of usage.values()) {
    const cost = entry.hasReportedCost && !entry.missingReportedCost
      ? entry.reportedCostUsd
      : costForUsage(entry.provider, entry.model, entry.inputTokens, entry.outputTokens);
    if (cost === null) return null;
    total += cost;
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}

function contextFor(operationId: string, deadlineAt: number): AIRequestContext {
  return {
    task: "workflow_generation",
    stage: "business_outcome",
    operationId,
    // Qualification is operator-triggered and isolated from normal user
    // generation. Its longer timeout is still bounded by each sample deadline.
    timeoutMs: 25_000,
    qualificationProbe: true,
    deadlineAt,
    attemptBudget: {
      remainingProviderAttempts: 8,
      totalProviderAttempts: 0,
      maxProviderAttempts: 8,
      maxAttemptsPerProvider: 8,
      deadlineAt,
    },
  };
}

async function runBusinessOutcome(
  provider: AIProvider,
  env: Record<string, string | undefined>,
  benchmarkCase: AIQualityCase,
  workspaceId: string,
  circuitStore: ProviderCircuitBreakerStore,
  providerFailures: SafeProviderFailure[],
  promptBudgetMeasurements: Array<Record<string, unknown>>,
  faultOnce = false,
  qualificationDeadlineAt = Number.POSITIVE_INFINITY,
  providerUsage: QualificationProviderUsage[] = [],
): Promise<{ observation: Observation; model: string; inputTokens: number; outputTokens: number; requestCount: number }> {
  const registry = new AIProviderRegistry();
  let shouldInject = faultOnce;
  const injectedProvider: AIProvider = {
    id: provider.id,
    capabilities: provider.capabilities,
    isConfigured: () => provider.isConfigured(),
    generateText: (request: AITextRequest, context: AIRequestContext) => {
      if (shouldInject) { shouldInject = false; throw new AIProviderError({ provider: provider.id, code: "AI_PROVIDER_OVERLOADED", status: 503, retryable: true }); }
      return provider.generateText(request, context);
    },
    generateStructured: <T>(request: AIStructuredRequest<T>, context: AIRequestContext) => {
      if (shouldInject) { shouldInject = false; throw new AIProviderError({ provider: provider.id, code: "AI_PROVIDER_OVERLOADED", status: 503, retryable: true }); }
      return provider.generateStructured(request, context);
    },
    ...(provider.serializeStructuredRequest ? {
      serializeStructuredRequest: (request: AIStructuredRequest<unknown>, model: string) =>
        provider.serializeStructuredRequest!(request, model),
    } : {}),
    generateWithTools: (request: AIToolRequest, context: AIRequestContext) => {
      if (shouldInject) { shouldInject = false; throw new AIProviderError({ provider: provider.id, code: "AI_PROVIDER_OVERLOADED", status: 503, retryable: true }); }
      return provider.generateWithTools(request, context);
    },
  };
  registry.register(injectedProvider);
  const gateway = createAIGateway(
    registry,
    env,
    circuitStore,
    noQualificationStore,
    workspaceId,
  );
  const operationId = randomUUID();
  const startedAt = Date.now();
  const deadlineAt = Math.min(startedAt + 25_000, qualificationDeadlineAt);
  let model = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let requestCount = 0;
  const usageByModel = new Map<string, ProviderModelUsage>();
  const onProviderAttempt = (attempt: AIProviderAttempt) => {
      requestCount += 1;
      providerUsage.push({
        observedAt: new Date().toISOString(),
        inputTokens: Number.isSafeInteger(attempt.inputTokens) ? Math.max(0, attempt.inputTokens ?? 0) : 0,
        outputTokens: Number.isSafeInteger(attempt.outputTokens) ? Math.max(0, attempt.outputTokens ?? 0) : 0,
        requests: 1,
        ...(Number.isSafeInteger(attempt.estimatedInputTokens) ? { estimatedInputTokens: attempt.estimatedInputTokens } : {}),
        ...(typeof attempt.status === "number" ? { status: attempt.status } : {}),
        ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}),
        ...(Number.isSafeInteger(attempt.retryAfterMs) ? { retryAfterMs: attempt.retryAfterMs } : {}),
      });
      const hasInputUsage = Number.isSafeInteger(attempt.inputTokens) && (attempt.inputTokens ?? -1) >= 0;
      const hasOutputUsage = Number.isSafeInteger(attempt.outputTokens) && (attempt.outputTokens ?? -1) >= 0;
      const hasReportedCost = typeof attempt.providerCostUsd === "number" &&
        Number.isFinite(attempt.providerCostUsd) && attempt.providerCostUsd >= 0;
      if (attempt.model && (hasInputUsage || hasOutputUsage || hasReportedCost)) {
        const usageProvider = attempt.provider ?? provider.id;
        const key = usageProvider + "/" + attempt.model;
        const current = usageByModel.get(key) ?? {
          provider: usageProvider, model: attempt.model, inputTokens: 0, outputTokens: 0,
          reportedCostUsd: 0, hasReportedCost: false, missingReportedCost: false,
        };
        if (hasInputUsage) current.inputTokens += attempt.inputTokens ?? 0;
        if (hasOutputUsage) current.outputTokens += attempt.outputTokens ?? 0;
        if (hasReportedCost) {
          current.reportedCostUsd += attempt.providerCostUsd ?? 0;
          current.hasReportedCost = true;
        } else if ((attempt.inputTokens ?? 0) > 0 || (attempt.outputTokens ?? 0) > 0) {
          current.missingReportedCost = true;
        }
        usageByModel.set(key, current);
      }
      if (attempt.errorCode || (typeof attempt.status === "number" && attempt.status >= 400)) {
        providerFailures.push({
          ...(typeof attempt.model === "string" ? { model: attempt.model } : {}),
          ...(Number.isSafeInteger(attempt.status) ? { status: attempt.status } : {}),
          ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}),
          ...(attempt.providerParam ? { providerParam: attempt.providerParam } : {}),
          ...(attempt.providerMessageCategory ? { providerMessageCategory: attempt.providerMessageCategory } : {}),
          ...(attempt.providerMessageCode ? { providerMessageCode: attempt.providerMessageCode } : {}),
          ...(attempt.providerReason ? { providerReason: attempt.providerReason } : {}),
          ...(attempt.providerRequestId ? { providerRequestId: attempt.providerRequestId } : {}),
          ...(attempt.stage ? { stage: attempt.stage } : {}),
          ...(Number.isSafeInteger(attempt.requestBytes) ? { requestBytes: attempt.requestBytes } : {}),
          ...(Number.isSafeInteger(attempt.estimatedInputTokens) ? { estimatedInputTokens: attempt.estimatedInputTokens } : {}),
          ...(Number.isSafeInteger(attempt.inputTokens) ? { inputTokens: attempt.inputTokens } : {}),
          ...(Number.isSafeInteger(attempt.outputTokens) ? { outputTokens: attempt.outputTokens } : {}),
          ...(Number.isSafeInteger(attempt.retryAfterMs) ? { retryAfterMs: attempt.retryAfterMs } : {}),
          ...(attempt.validationIssues?.length ? { validationIssues: attempt.validationIssues.slice(0, 8) } : {}),
        });
        if (providerFailures.length > 100) providerFailures.shift();
      }
  };
  const nodeCatalog = getExecutableNodeCatalog();
  const sharedContext = contextFor(operationId, deadlineAt);
  const gatewayGenerateStructured = async (requestArgs: {
    task: "workflow_generation" | "workflow_schema_repair";
    stage: "business_outcome" | "schema_repair";
    systemPrompt: string;
    prompt: string;
  }) => {
    const response = await gateway.generateStructured({
      systemPrompt: requestArgs.systemPrompt,
      prompt: requestArgs.prompt,
      maxOutputTokens: 2_200,
      ...(requestArgs.task === "workflow_generation"
        ? {
            schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA,
            validate: (value: unknown, selectedProvider) => validateWorkflowPlannerEnvelope(value, "registry", selectedProvider || provider.id),
          }
        : {}),
    }, {
      ...sharedContext,
      task: requestArgs.task,
      stage: requestArgs.stage,
      onProviderAttempt,
    });
    model = response.model;
    inputTokens += response.usage.inputTokens;
    outputTokens += response.usage.outputTokens;
    return {
      parsed: response.output,
      modelUsed: response.model,
      fallbackUsed: response.fallbackUsed,
      usage: response.usage,
    };
  };
  const getRequestBudgets = (args: {
    task?: "workflow_generation" | "workflow_schema_repair";
    systemPrompt: string;
    prompt: string;
    maxOutputTokens: number;
  }) => {
    const task = args.task ?? "workflow_generation";
    return gateway.getRequestBudgets(
      {
        ...args,
        ...(task === "workflow_generation" ? { schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } : {}),
      },
      { task },
    );
  };

  const result = await generateWorkflow({
    prompt: benchmarkCase.prompt,
    nodeCatalog,
    mode: "registry",
    onProviderAttempt,
    gatewayGenerateStructured,
    getRequestBudgets,
    onPromptMeasure: (measurement: {
      pass: string;
      systemPromptBytes: number;
      requestBudgets: Array<Record<string, unknown>>;
      fitsAtLeastOneModel: boolean;
    }) => {
      if (promptBudgetMeasurements.length < 200) {
        promptBudgetMeasurements.push({
          provider: provider.id,
          pass: measurement.pass,
          systemPromptBytes: measurement.systemPromptBytes,
          requestBudgets: measurement.requestBudgets,
          fitsAtLeastOneModel: measurement.fitsAtLeastOneModel,
        });
      }
    },
  });
  const expectedModel = provider.id === "gemini"
    ? env.GEMINI_AI_MODEL
    : provider.id === "groq"
      ? env.GROQ_AI_MODEL
      : env.CLOUDFLARE_AI_MODEL;
  if (!expectedModel || !model || model !== expectedModel) {
    throw new AIProviderError({
      provider: provider.id,
      code: "AI_QUALIFICATION_MODEL_MISMATCH",
      message: "The benchmark did not execute the exact model selected for qualification.",
    });
  }
  if ((result as { requiresSchemaRepair?: boolean }).requiresSchemaRepair === true) {
    type QualificationRegistryStep = {
      id: string;
      nodeId: string;
      operationId: string;
      kind: "trigger" | "action";
      input: Record<string, unknown>;
    };
    const plannedSteps = result.registrySteps as QualificationRegistryStep[];
    const invalidSteps = plannedSteps.map((step: QualificationRegistryStep) => ({
      ...step,
      validationIssues: [{ path: "", code: "schema_completion_required" }],
    }));
    const repairs = await repairRegistryStepInputs({
      prompt: benchmarkCase.prompt,
      invalidSteps,
      nodeCatalog,
      onProviderAttempt,
      gatewayGenerateStructured,
      getRequestBudgets,
      onPromptMeasure: (measurement: {
        pass: string;
        systemPromptBytes: number;
        requestBudgets: Array<Record<string, unknown>>;
        fitsAtLeastOneModel: boolean;
      }) => {
        if (promptBudgetMeasurements.length < 200) {
          promptBudgetMeasurements.push({
            provider: provider.id,
            pass: measurement.pass,
            systemPromptBytes: measurement.systemPromptBytes,
            requestBudgets: measurement.requestBudgets,
            fitsAtLeastOneModel: measurement.fitsAtLeastOneModel,
          });
        }
      },
    });
    const normalizedRepairs = repairs as Array<{ id: string; input: Record<string, unknown> }>;
    const repairsById = new Map(normalizedRepairs.map((repair) => [repair.id, repair.input] as const));
    if (repairsById.size !== plannedSteps.length ||
        plannedSteps.some((step: QualificationRegistryStep) => !repairsById.has(step.id))) {
      throw new Error("AI_SCHEMA_REPAIR_INVALID_RESPONSE");
    }
    for (const step of plannedSteps) {
      step.input = repairsById.get(step.id)!;
    }
  }
  if (!("registrySteps" in result) || !Array.isArray(result.registrySteps) || !Array.isArray(result.edges)) {
    throw new Error("AI_BENCHMARK_PLANNER_DID_NOT_RETURN_A_GRAPH");
  }
  let validation = validateRegisteredSteps(result.registrySteps);
  let schemaRepairAttempted = (result as { requiresSchemaRepair?: boolean }).requiresSchemaRepair === true;
  if (!validation.steps && !schemaRepairAttempted && validation.invalidStepIds?.length) {
    schemaRepairAttempted = true;
    const invalidIds = new Set(validation.invalidStepIds);
    const invalidSteps = (result.registrySteps as Array<Record<string, unknown>>)
      .filter((step) => typeof step.id === "string" && invalidIds.has(step.id))
      .map((step) => ({ ...step, validationIssues: validation.validationIssues ?? [] }));
    const repairs = await repairRegistryStepInputs({
      prompt: benchmarkCase.prompt,
      invalidSteps,
      nodeCatalog,
      onProviderAttempt,
      gatewayGenerateStructured,
      getRequestBudgets,
      onPromptMeasure: (measurement: {
        pass: string; systemPromptBytes: number;
        requestBudgets: Array<Record<string, unknown>>;
        fitsAtLeastOneModel: boolean;
      }) => {
        if (promptBudgetMeasurements.length < 200) promptBudgetMeasurements.push({
          provider: provider.id, pass: measurement.pass,
          systemPromptBytes: measurement.systemPromptBytes,
          requestBudgets: measurement.requestBudgets,
          fitsAtLeastOneModel: measurement.fitsAtLeastOneModel,
        });
      },
    });
    const repairsById = new Map((repairs as Array<{ id: string; input: Record<string, unknown> }>)
      .map((repair) => [repair.id, repair.input] as const));
    for (const step of result.registrySteps as Array<Record<string, unknown>>) {
      const repaired = typeof step.id === "string" ? repairsById.get(step.id) : undefined;
      if (repaired) step.input = repaired;
    }
    validation = validateRegisteredSteps(result.registrySteps);
  }
  if (!validation.steps || validation.steps.length !== result.registrySteps.length) {
    const reason = !validation.error ? "registered_step_validation_failed"
      : validation.error.includes("Unknown registry operation") ? "unknown_registry_operation"
        : validation.error.startsWith("Invalid input for registry step") ? "invalid_registered_input"
          : validation.error.includes("exactly one trigger") ? "invalid_trigger_topology"
            : validation.error.includes("unique IDs") ? "invalid_step_shape"
              : "registered_step_validation_failed";
    throw new AIProviderError({
      provider: provider.id,
      code: "AI_UNSAFE_WORKFLOW",
      providerModel: model || undefined,
      providerReason: reason,
      validationIssues: validation.validationIssues,
      message: "Generated registered steps failed server-side operation validation.",
    });
  }
  const graded = benchmarkCase.grade({ registrySteps: result.registrySteps, edges: result.edges });
  const costUsd = costForProviderAttempts(usageByModel, {
    provider: provider.id,
    model: model || (env.GROQ_AI_MODEL || env.CLOUDFLARE_AI_MODEL || ""),
    inputTokens,
    outputTokens,
  });
  return {
    observation: {
      ...graded,
      latencyMs: Math.max(0, Date.now() - startedAt),
      costUsd,
    },
    model,
    inputTokens,
    outputTokens,
    requestCount,
  };
}

function summarize(observations: Observation[]): AIQualityMetrics {
  const task = observations.filter((x) => x.recoveryProbeSucceeded === undefined);
  const average = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const sorted = task.map((x) => x.latencyMs).filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] : Number.POSITIVE_INFINITY;
  const successful = task.filter((x) => x.taskCorrect);
  const successfulCosts = successful.map((x) => x.costUsd);
  const costComplete = successful.length > 0 && successfulCosts.every((x) => typeof x === "number" && Number.isFinite(x) && x >= 0);
  const schema = task.filter((x) => x.schemaValid !== null);
  const graph = task.filter((x) => x.workflowGraphCorrectness !== undefined);
  const recovery = observations.filter((x) => x.recoveryProbeSucceeded !== undefined);
  return {
    schemaValidRate: schema.length ? average(schema.map((x) => Number(x.schemaValid))) : null,
    workflowGraphCorrectness: graph.length ? average(graph.map((x) => Number(x.workflowGraphCorrectness))) : null,
    toolCallAccuracy: null,
    taskAccuracy: task.length ? average(task.map((x) => Number(x.taskCorrect))) : 0,
    p95LatencyMs: p95,
    costPerSuccessfulOperationUsd: costComplete ? successfulCosts.reduce<number>((sum, x) => sum + (x as number), 0) / successful.length : null,
    recoveryRate: recovery.length ? average(recovery.map((x) => Number(x.recoveryProbeSucceeded))) : 0,
    successfulOperations: successful.length,
  };
}

export async function POST(request: NextRequest) {
  const access = await getAIProviderManagerAccess();
  if (!access.ok) return json({ error: access.message }, access.status);
  let body: unknown;
  try { body = await request.json(); } catch { return json({ error: "Request body must be valid JSON." }, 400); }
  const input = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (typeof input.provider !== "string" || !providers.has(input.provider as AIProviderId)) return json({ error: "Choose Gemini, Groq or Cloudflare." }, 400);
  if (input.model !== undefined && (typeof input.model !== "string" || !input.model.trim())) {
    return json({ errorCode: "AI_QUALIFICATION_MODEL_INVALID", error: "The requested qualification model is invalid." }, 400);
  }
  const providerId = input.provider as AIProviderId;
  const workspaceId = access.workspace.id;
  const credentials = await getWorkspaceAIProviderCredentials(workspaceId);
  if (!credentials.status[providerId].verified || !credentials.credentials[providerId]) {
    return json({
      errorCode: "AI_PROVIDER_CREDENTIAL_NOT_VERIFIED",
      error: "Save the workspace key and pass Test connection before running the 20-sample qualification.",
      provider: providerId,
      customerCreditsCharged: 0,
    }, 409);
  }

  const baseEnv = buildWorkspaceAIProviderEnvironment(process.env, "byok", credentials);
  const configuredModels = providerId === "gemini"
    ? [
      baseEnv.GEMINI_AI_MODEL || "gemini-3.8-flash",
      baseEnv.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite",
    ].filter((model, index, values) => values.indexOf(model) === index)
    : providerId === "groq"
      ? [baseEnv.GROQ_AI_MODEL || "openai/gpt-oss-120b"]
      : [baseEnv.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast"];
  if (!configuredModels.length || configuredModels.some((model) => !/^[a-zA-Z0-9@._:/-]{1,100}$/.test(model))) {
    return json({
      errorCode: "AI_QUALIFICATION_MODEL_CONFIGURATION_INVALID",
      error: "The configured provider model IDs are invalid. No benchmark was run.",
      provider: providerId,
      customerCreditsCharged: 0,
    }, 409);
  }
  const requestedModel = typeof input.model === "string" ? input.model.trim() : "";
  if (requestedModel && !configuredModels.includes(requestedModel)) {
    return json({
      errorCode: "AI_QUALIFICATION_MODEL_NOT_CONFIGURED",
      error: "Only a model already configured for this workspace provider can be qualified.",
      provider: providerId,
      customerCreditsCharged: 0,
    }, 400);
  }
  const selectedModel = requestedModel || configuredModels[0]!;
  const pricing = MODEL_PRICING[providerId + "/" + selectedModel];
  if (!pricing) {
    return json({
      errorCode: "AI_QUALIFICATION_PRICING_UNAVAILABLE",
      error: "Rexnora does not have a verified price for this exact model. No qualification was run.",
      provider: providerId, model: selectedModel, customerCreditsCharged: 0,
    }, 409);
  }
  const modelSelectionEnv = providerId === "gemini"
    ? { GEMINI_AI_MODEL: selectedModel }
    : providerId === "groq"
      ? { GROQ_AI_MODEL: selectedModel }
      : { CLOUDFLARE_AI_MODEL: selectedModel };
  const env = {
    ...baseEnv,
    ...modelSelectionEnv,
    NODE_ENV: "production",
    AI_PRIMARY_PROVIDER: providerId,
    AI_AUTO_FALLBACK_ENABLED: "false",
    AI_FAILOVER_ORDER: "",
    AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION: "false",
  };
  const registry = createDefaultAIProviderRegistry(env);
  const provider = registry.get(providerId);
  if (!provider?.isConfigured()) return json({ errorCode: "AI_NOT_CONFIGURED", error: "The verified workspace provider key is not available.", customerCreditsCharged: 0 }, 409);

  const cases = getAIQualityCases("workflow_generation");
  if (cases.length !== 20) return json({ errorCode: "AI_QUALIFICATION_DATASET_INVALID", error: "The workflow-generation benchmark must contain exactly 20 cases." }, 500);

  const datasetSha256 = getAIQualityDatasetSha256("workflow_generation");
  const runStore = new AIProviderQualificationRunStore();
  const requestedRunId = typeof input.runId === "string" ? input.runId : "";
  if (!requestedRunId) {
    try {
      let active = await runStore.findActive(workspaceId, providerId);
      if (active && (active.model !== selectedModel ||
          active.benchmark_version !== AI_QUALITY_BENCHMARK_VERSION ||
          active.dataset_sha256 !== datasetSha256)) {
        return json({
          errorCode: "AI_QUALIFICATION_RUN_ALREADY_ACTIVE",
          error: "A different model qualification is already active for this workspace/provider. Resume or finish it before starting another model.",
          runId: active.id,
          model: active.model,
          customerCreditsCharged: 0,
        }, 409);
      }
      if (!active) {
        try {
          active = await runStore.create({
            workspaceId,
            provider: providerId,
            model: selectedModel,
            benchmarkVersion: AI_QUALITY_BENCHMARK_VERSION,
            datasetSha256,
          });
        } catch {
          // Another tab may have won the unique active-run race. Re-read and
          // resume it rather than starting a second provider stream.
          active = await runStore.findActive(workspaceId, providerId);
          if (!active || active.model !== selectedModel ||
              active.benchmark_version !== AI_QUALITY_BENCHMARK_VERSION ||
              active.dataset_sha256 !== datasetSha256) throw new Error("AI_QUALIFICATION_RUN_CREATE_FAILED");
        }
      }
      return json({
        success: true,
        complete: false,
        status: "queued",
        runId: active.id,
        provider: providerId,
        model: selectedModel,
        progress: {
          samplesCompleted: active.next_sample_index,
          totalSamples: cases.length,
          recoveryCompleted: active.recovery_count,
          totalRecoverySamples: 3,
        },
        customerCreditsCharged: 0,
        providerBilledBYOK: true,
        note: "Qualification is resumable and provider-paced. Rexnora runs one sample per request; no parallel request burst is started.",
      });
    } catch {
      return json({
        errorCode: "AI_QUALIFICATION_RUN_CREATE_FAILED",
        error: "Rexnora could not start or resume a provider-paced qualification run.",
        customerCreditsCharged: 0,
      }, 503);
    }
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedRunId)) {
    return json({ errorCode: "AI_QUALIFICATION_RUN_INVALID", error: "The qualification run ID is invalid." }, 400);
  }

  let run: QualificationRunRow | null;
  try {
    run = await runStore.claim(requestedRunId, workspaceId);
  } catch {
    return json({ errorCode: "AI_QUALIFICATION_RUN_STORE_UNAVAILABLE", error: "Rexnora could not load the qualification run.", customerCreditsCharged: 0 }, 503);
  }
  if (!run) {
    try {
      const active = await runStore.findActive(workspaceId, providerId);
      if (active?.id === requestedRunId && active.model === selectedModel) {
        return json({
          success: true,
          complete: false,
          status: "waiting",
          runId: active.id,
          provider: providerId,
          model: selectedModel,
          waitMs: 2_000,
          progress: {
            samplesCompleted: active.next_sample_index,
            totalSamples: cases.length,
            recoveryCompleted: active.recovery_count,
            totalRecoverySamples: 3,
          },
          customerCreditsCharged: 0,
          providerBilledBYOK: true,
        });
      }
    } catch {
      return json({ errorCode: "AI_QUALIFICATION_RUN_STORE_UNAVAILABLE", error: "Rexnora could not inspect the active qualification lease.", customerCreditsCharged: 0 }, 503);
    }
    return json({
      errorCode: "AI_QUALIFICATION_RUN_BUSY",
      error: "This qualification run is already processing another sample or has expired.",
      retryAfterMs: 2_000,
      customerCreditsCharged: 0,
    }, 409);
  }
  if (run.provider !== providerId || run.model !== selectedModel ||
      run.benchmark_version !== AI_QUALITY_BENCHMARK_VERSION || run.dataset_sha256 !== datasetSha256 ||
      !run.lease_token) {
    try {
      if (run.lease_token) {
        await runStore.append({
          runId: run.id, workspaceId, leaseToken: run.lease_token,
          expectedSampleIndex: run.next_sample_index, nextSampleIndex: run.next_sample_index,
          recoveryCount: run.recovery_count, observations: [], recoveryResults: [],
          providerFailures: [], promptBudgetMeasurements: [], nextAllowedAt: run.next_allowed_at,
        });
      }
    } catch { /* a stale/invalid lease will expire and be reclaimable */ }
    return json({
      errorCode: "AI_QUALIFICATION_RUN_MISMATCH",
      error: "The qualification run does not match this provider, model or benchmark dataset.",
      customerCreditsCharged: 0,
    }, 409);
  }

  const releaseClaim = async (nextAllowedAt: string | null) => runStore.append({
    runId: run.id,
    workspaceId,
    leaseToken: run.lease_token!,
    expectedSampleIndex: run.next_sample_index,
    nextSampleIndex: run.next_sample_index,
    recoveryCount: run.recovery_count,
    observations: [],
    recoveryResults: [],
    providerFailures: [],
    promptBudgetMeasurements: [],
    nextAllowedAt,
  });

  const started = Date.now();
  const qualificationDeadlineAt = started + 52_000;
  const observations = Array.isArray(run.observations) ? run.observations as Observation[] : [];
  const recoveryResults = Array.isArray(run.recovery_results) ? run.recovery_results as boolean[] : [];
  const storedFailures = Array.isArray(run.provider_failures) ? run.provider_failures as SafeProviderFailure[] : [];
  const storedMeasurements = Array.isArray(run.prompt_budget_measurements) ? run.prompt_budget_measurements as Array<Record<string, unknown>> : [];
  const newProviderFailures: SafeProviderFailure[] = [];
  const newPromptBudgetMeasurements: Array<Record<string, unknown>> = [];

  if (run.next_allowed_at && Date.parse(run.next_allowed_at) > Date.now()) {
    const waitMs = Date.parse(run.next_allowed_at) - Date.now();
    try { await releaseClaim(run.next_allowed_at); } catch {
      return json({ errorCode: "AI_QUALIFICATION_RUN_APPEND_FAILED", error: "Could not release the qualification scheduler lease.", customerCreditsCharged: 0 }, 503);
    }
    return json({
      success: true,
      complete: false,
      status: "waiting",
      runId: run.id,
      provider: providerId,
      model: selectedModel,
      waitMs,
      nextAllowedAt: run.next_allowed_at,
      progress: {
        samplesCompleted: run.next_sample_index,
        totalSamples: cases.length,
        recoveryCompleted: run.recovery_count,
        totalRecoverySamples: 3,
      },
      customerCreditsCharged: 0,
      providerBilledBYOK: true,
    });
  }

  // Recheck persisted provider usage before dispatch. A single request larger
  // than the configured soft TPM cannot be made safe by waiting for old calls
  // to expire, so pause the run until its provider-specific soft budget changes.
  const priorUsageWindow = observations.flatMap((observation) => observation.providerAttempts ?? []);
  const priorScheduleFailures = storedFailures.filter((failure) =>
    failure.stage !== "sample_failure" && failure.stage !== "recovery_probe"
  );
  const priorSchedule = getQualificationSchedule(providerId, priorScheduleFailures, priorUsageWindow, env);
  if (priorSchedule.requestExceedsSoftTokenLimit) {
    try { await releaseClaim(null); } catch {
      return json({ errorCode: "AI_QUALIFICATION_RUN_APPEND_FAILED", error: "Could not release the qualification lease after its soft TPM preflight.", runId: run.id, customerCreditsCharged: 0 }, 503);
    }
    return json({
      errorCode: "AI_QUALIFICATION_SOFT_TPM_EXCEEDED",
      error: "The recent provider-reported request size exceeds Rexnora's configured soft tokens-per-minute budget for this provider. No further provider request was dispatched. Adjust the provider-specific AI_QUALIFICATION_*_SOFT_TOKENS_PER_MINUTE setting to match the actual key tier, then resume this run.",
      status: "blocked",
      runId: run.id,
      provider: providerId,
      model: selectedModel,
      scheduler: priorSchedule,
      progress: {
        samplesCompleted: run.next_sample_index,
        totalSamples: 20,
        recoveryCompleted: run.recovery_count,
        totalRecoverySamples: 3,
      },
      customerCreditsCharged: 0,
      providerBilledBYOK: true,
    }, 409);
  }

  type SampleResult = {
    observation: Observation;
    model: string;
    inputTokens: number;
    outputTokens: number;
    requestCount: number;
    providerAttempts: QualificationProviderUsage[];
  };

  const recordSafeFailure = (caught: unknown, model: string, stage: string) => {
    const value = caught && typeof caught === "object"
      ? caught as {
        code?: unknown; message?: unknown; status?: unknown; providerStatus?: unknown;
        providerParam?: unknown; providerMessageCategory?: unknown; providerMessageCode?: unknown;
        providerReason?: unknown; providerRequestId?: unknown; providerModel?: unknown;
        requestBytes?: unknown; estimatedInputTokens?: unknown;
        inputTokens?: unknown; outputTokens?: unknown; retryAfterMs?: unknown;
        validationIssues?: unknown;
      }
      : {};
    const rawCode = value.code;
    const errorCode = caught instanceof AIProviderError ? caught.code
      : typeof rawCode === "string" && /^AI_[A-Z0-9_]{1,80}$/.test(rawCode) ? rawCode
        : caught instanceof Error && /^AI_[A-Z0-9_]{1,80}$/.test(caught.message)
          ? caught.message : "AI_BENCHMARK_SAMPLE_FAILED";
    const status = Number(value.providerStatus ?? value.status);
    const validationIssues = Array.isArray(value.validationIssues)
      ? value.validationIssues.slice(0, 8).flatMap((issue) => {
          if (!issue || typeof issue !== "object") return [];
          const row = issue as Record<string, unknown>;
          if (typeof row.path !== "string" || typeof row.code !== "string") return [];
          return [{ path: row.path.slice(0, 120), code: row.code.replace(/[^a-z0-9_]/gi, "").slice(0, 60) }];
        })
      : undefined;
    const failure: SafeProviderFailure = {
      model: typeof value.providerModel === "string" ? value.providerModel : model,
      errorCode,
      ...(Number.isSafeInteger(status) ? { status } : {}),
      ...(typeof value.providerParam === "string" ? { providerParam: value.providerParam } : {}),
      ...(typeof value.providerMessageCategory === "string" ? { providerMessageCategory: value.providerMessageCategory } : {}),
      ...(typeof value.providerMessageCode === "string" ? { providerMessageCode: value.providerMessageCode } : {}),
      ...(typeof value.providerReason === "string" ? { providerReason: value.providerReason } : {}),
      ...(typeof value.providerRequestId === "string" ? { providerRequestId: value.providerRequestId } : {}),
      ...(Number.isSafeInteger(value.requestBytes) ? { requestBytes: Number(value.requestBytes) } : {}),
      ...(Number.isSafeInteger(value.estimatedInputTokens) ? { estimatedInputTokens: Number(value.estimatedInputTokens) } : {}),
      ...(Number.isSafeInteger(value.inputTokens) ? { inputTokens: Number(value.inputTokens) } : {}),
      ...(Number.isSafeInteger(value.outputTokens) ? { outputTokens: Number(value.outputTokens) } : {}),
      ...(Number.isSafeInteger(value.retryAfterMs) ? { retryAfterMs: Number(value.retryAfterMs) } : {}),
      ...(validationIssues?.length ? { validationIssues } : {}),
      stage,
    };
    newProviderFailures.push(failure);
    if (newProviderFailures.length > 100) newProviderFailures.shift();
  };

  const runSample = async (benchmarkCase: AIQualityCase): Promise<SampleResult> => {
    const sampleStartedAt = Date.now();
    const sampleUsage: QualificationProviderUsage[] = [];
    try {
      const result = await runBusinessOutcome(
        provider, env, benchmarkCase, workspaceId,
        new InMemoryCircuitBreakerStore(), newProviderFailures,
        newPromptBudgetMeasurements, false, qualificationDeadlineAt, sampleUsage,
      );
      return { ...result, providerAttempts: sampleUsage };
    } catch (caught) {
      recordSafeFailure(caught, selectedModel, "sample_failure");
      return {
        observation: {
          schemaValid: false, taskCorrect: false, workflowGraphCorrectness: false,
          latencyMs: Math.max(0, Date.now() - sampleStartedAt), costUsd: null,
          providerUsage: {
            observedAt: new Date().toISOString(),
            inputTokens: sampleUsage.reduce((sum, usage) => sum + usage.inputTokens, 0),
            outputTokens: sampleUsage.reduce((sum, usage) => sum + usage.outputTokens, 0),
            requests: sampleUsage.reduce((sum, usage) => sum + usage.requests, 0),
          },
          providerAttempts: sampleUsage,
        },
        model: selectedModel,
        inputTokens: sampleUsage.reduce((sum, usage) => sum + usage.inputTokens, 0),
        outputTokens: sampleUsage.reduce((sum, usage) => sum + usage.outputTokens, 0),
        requestCount: sampleUsage.reduce((sum, usage) => sum + usage.requests, 0),
        providerAttempts: sampleUsage,
      };
    }
  };

  const runRecoveryProbe = async (benchmarkCase: AIQualityCase): Promise<{
    success: boolean; inputTokens: number; outputTokens: number; requestCount: number;
    providerAttempts: QualificationProviderUsage[];
  }> => {
    const recoveryUsage: QualificationProviderUsage[] = [];
    try {
      const result = await runBusinessOutcome(
        provider, env, benchmarkCase, workspaceId, new InMemoryCircuitBreakerStore(),
        newProviderFailures, newPromptBudgetMeasurements, true, qualificationDeadlineAt, recoveryUsage,
      );
      return {
        success: true,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        requestCount: result.requestCount,
        providerAttempts: recoveryUsage,
      };
    } catch (recoveryFailure) {
      recordSafeFailure(recoveryFailure, selectedModel, "recovery_probe");
      return {
        success: false,
        inputTokens: recoveryUsage.reduce((sum, usage) => sum + usage.inputTokens, 0),
        outputTokens: recoveryUsage.reduce((sum, usage) => sum + usage.outputTokens, 0),
        requestCount: recoveryUsage.reduce((sum, usage) => sum + usage.requests, 0),
        providerAttempts: recoveryUsage,
      };
    }
  };

  let nextSampleIndex = run.next_sample_index;
  let nextRecoveryCount = run.recovery_count;
  const addedObservations: Observation[] = [];
  const addedRecoveryResults: boolean[] = [];

  // A single request executes exactly one benchmark item. Twenty normal samples
  // and three recovery probes are resumed by the authenticated dashboard.
  if (nextSampleIndex < cases.length) {
    const sample = await runSample(cases[nextSampleIndex]!);
    const providerUsage = sample.observation.providerUsage ?? {
      observedAt: new Date().toISOString(),
      inputTokens: sample.inputTokens,
      outputTokens: sample.outputTokens,
      requests: sample.requestCount,
    };
    addedObservations.push({ ...sample.observation, providerUsage, providerAttempts: sample.providerAttempts });
    nextSampleIndex += 1;
  } else if (nextRecoveryCount < 3) {
    const recovery = await runRecoveryProbe(cases[nextRecoveryCount]!);
    addedRecoveryResults.push(recovery.success);
    addedObservations.push({
      schemaValid: null,
      taskCorrect: false,
      latencyMs: 0,
      costUsd: null,
      recoveryProbeSucceeded: recovery.success,
      providerUsage: {
        observedAt: new Date().toISOString(),
        inputTokens: recovery.inputTokens,
        outputTokens: recovery.outputTokens,
        requests: recovery.requestCount,
      },
      providerAttempts: recovery.providerAttempts,
    });
    nextRecoveryCount += 1;
  }

  const allFailures = [...storedFailures, ...newProviderFailures];
  const combinedObservationsForScheduling = [...observations, ...addedObservations];
  const usageWindow = combinedObservationsForScheduling.flatMap((observation) =>
    observation.providerAttempts ?? []
  );
  const scheduleFailures = allFailures.filter((failure) =>
    failure.stage !== "sample_failure" && failure.stage !== "recovery_probe"
  );
  const schedule = getQualificationSchedule(providerId, scheduleFailures, usageWindow, env);
  const complete = nextSampleIndex === cases.length && nextRecoveryCount === 3;
  const softTpmBlocked = !complete && schedule.requestExceedsSoftTokenLimit;
  const nextAllowedAt = complete || softTpmBlocked ? null : new Date(Date.now() + schedule.delayMs).toISOString();

  let savedRun;
  try {
    savedRun = await runStore.append({
      runId: run.id,
      workspaceId,
      leaseToken: run.lease_token!,
      expectedSampleIndex: run.next_sample_index,
      nextSampleIndex,
      recoveryCount: nextRecoveryCount,
      observations: addedObservations,
      recoveryResults: addedRecoveryResults,
      providerFailures: newProviderFailures,
      promptBudgetMeasurements: newPromptBudgetMeasurements,
      nextAllowedAt,
    });
  } catch {
    return json({
      errorCode: "AI_QUALIFICATION_RUN_APPEND_FAILED",
      error: "The provider result was received, but Rexnora could not persist qualification progress. Do not assume this sample was recorded; wait for the run lease to expire before retrying.",
      runId: run.id,
      customerCreditsCharged: 0,
      providerBilledBYOK: true,
    }, 503);
  }

  const combinedObservations = [...observations, ...addedObservations];
  const combinedRecoveryResults = [...recoveryResults, ...addedRecoveryResults];
  const combinedFailures = [...storedFailures, ...newProviderFailures];
  const combinedMeasurements = [...storedMeasurements, ...newPromptBudgetMeasurements];

  if (softTpmBlocked) {
    return json({
      success: false,
      complete: false,
      status: "blocked",
      errorCode: "AI_QUALIFICATION_SOFT_TPM_EXCEEDED",
      error: "The measured provider request size exceeds Rexnora's configured soft TPM budget. No additional provider requests will run until the provider-specific soft TPM setting is adjusted.",
      runId: savedRun.id,
      provider: providerId,
      model: selectedModel,
      scheduler: schedule,
      progress: {
        samplesCompleted: nextSampleIndex,
        totalSamples: cases.length,
        recoveryCompleted: nextRecoveryCount,
        totalRecoverySamples: 3,
      },
      customerCreditsCharged: 0,
      providerBilledBYOK: true,
    }, 409);
  }

  if (!complete) {
    return json({
      success: true,
      complete: false,
      status: "queued",
      runId: run.id,
      provider: providerId,
      model: selectedModel,
      waitMs: nextAllowedAt ? Math.max(0, Date.parse(nextAllowedAt) - Date.now()) : 0,
      nextAllowedAt,
      progress: {
        samplesCompleted: nextSampleIndex,
        totalSamples: cases.length,
        recoveryCompleted: nextRecoveryCount,
        totalRecoverySamples: 3,
        percent: Math.round(((nextSampleIndex + nextRecoveryCount) / (cases.length + 3)) * 100),
      },
      latestSample: addedObservations[0] ? {
        taskCorrect: addedObservations[0].taskCorrect,
        schemaValid: addedObservations[0].schemaValid,
        workflowGraphCorrectness: addedObservations[0].workflowGraphCorrectness,
      } : undefined,
      latestFailures: newProviderFailures.slice(0, 8),
      scheduler: schedule,
      customerCreditsCharged: 0,
      providerBilledBYOK: true,
    });
  }

  const metrics = summarize(combinedObservations);
  const thresholds = AI_QUALITY_THRESHOLDS.workflow_generation;
  const assessment = assessAIModelQualification("workflow_generation", metrics, cases.length, combinedRecoveryResults.length, thresholds);
  let persisted = false;
  let persistedEligibility: boolean | undefined;
  let reasons = assessment.reasons;
  try {
    const saved = await new SupabaseAIModelQualityStore().recordEvaluation({
      provider: providerId,
      model: selectedModel,
      task: "workflow_generation",
      benchmarkVersion: AI_QUALITY_BENCHMARK_VERSION,
      datasetSha256,
      sampleCount: cases.length,
      recoverySampleCount: combinedRecoveryResults.length,
      metrics,
      thresholds,
    });
    persisted = true;
    persistedEligibility = saved.eligible;
    reasons = saved.reasons;
  } catch {
    return json({
      errorCode: "AI_QUALIFICATION_PERSIST_FAILED",
      error: "The 20-sample benchmark finished, but Rexnora could not persist its qualification result. No model was made eligible.",
      provider: providerId, model: selectedModel, metrics, reasons,
      providerFailures: combinedFailures.slice(0, 40),
      promptBudgetMeasurements: combinedMeasurements.slice(0, 200),
      sampleCount: cases.length, recoverySampleCount: combinedRecoveryResults.length,
      durationMs: Date.now() - started,
      customerCreditsCharged: 0,
      providerBilledBYOK: true,
    }, 503);
  }

  return json({
    success: true,
    complete: true,
    status: "completed",
    runId: savedRun.id,
    provider: providerId,
    model: selectedModel,
    benchmarkVersion: AI_QUALITY_BENCHMARK_VERSION,
    datasetSha256,
    sampleCount: cases.length,
    recoverySampleCount: combinedRecoveryResults.length,
    metrics,
    providerFailures: combinedFailures.slice(0, 40),
    promptBudgetMeasurements: combinedMeasurements.slice(0, 200),
    thresholds,
    eligible: persistedEligibility === true,
    reasons,
    persisted,
    pricePerMillionTokens: pricing,
    pricingSource: pricing.source,
    costBasis: "Provider-reported attempt cost when available; otherwise all observed provider-attempt tokens multiplied by the configured published model rate. This is not invoice reconciliation.",
    durationMs: Date.now() - started,
    customerCreditsCharged: 0,
    providerBilledBYOK: true,
    note: "This qualification used 20 normal workflow-generation samples plus 3 controlled recovery probes. Exactly one sample/probe ran per authenticated request; requests were provider-paced and Retry-After was persisted between samples. The actual business-outcome planner, selected operation schemas, structured workflow schema, graph topology and registered-step validators were exercised. No Rexnora AI credits were reserved or charged; the provider may bill the saved BYOK account directly. Drafts were not saved, activated or executed.",
  });
}
}
