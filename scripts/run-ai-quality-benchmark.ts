import { randomUUID } from "node:crypto";
import { AIProviderError } from "../lib/ai/errors";
import { generateWorkflow, repairRegistryStepInputs } from "../lib/workflows/ai-workflow-generator.cjs";
import { getExecutableNodeCatalog } from "../nodes/registry";
import { validateRegisteredSteps } from "../nodes/validate-steps";
import { validateWorkflowPlannerEnvelope, WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } from "../lib/ai/validation/workflow-schema";
import { createAIGateway } from "../lib/ai/gateway";
import { InMemoryCircuitBreakerStore } from "../lib/ai/circuit-breaker";
import { createDefaultAIProviderRegistry, AIProviderRegistry } from "../lib/ai/registry";
import { routeAIRequests } from "../lib/ai/router";
import { SupabaseAIModelQualityStore } from "../lib/ai/quality/store";
import type { AIModelQualityStore } from "../lib/ai/quality/types";
import type { AIProvider, AIProviderAttempt, AIProviderId, AIRequestContext, AITextRequest, AIStructuredRequest, AIToolRequest } from "../lib/ai/types";
import type { AITask } from "../lib/ai/types";
import type { AIQualityCase } from "../lib/ai/quality/benchmark-dataset";
import { AI_QUALITY_TASKS, getAIQualityCases } from "../lib/ai/quality/benchmark-dataset";
import { benchmarkAttemptCost, benchmarkDatasetSha256, qualifyBenchmark } from "./ai-quality-benchmark";
import type { BenchmarkObservation } from "./ai-quality-benchmark";

type Pricing = { inputUsdPer1MTokens: number; outputUsdPer1MTokens: number };
type Cli = { provider: AIProviderId; task: AITask; model?: string; recoveryProbes: number; dryRun: boolean };

const noQualificationStore: AIModelQualityStore = {
  listEligibleModels: async () => [],
  recordEvaluation: async () => ({ eligible: false, reasons: ["benchmark_probe_store_is_read_only"] }),
};

function parseCli(argv: string[]): Cli {
  const values = new Map<string, string>();
  for (const token of argv) {
    if (!token.startsWith("--")) throw new Error("Unknown argument: " + token);
    const [key, ...rest] = token.slice(2).split("=");
    values.set(key, rest.join("=") || "true");
  }
  const task = values.get("task");
  const provider = (values.get("provider") || process.env.AI_PRIMARY_PROVIDER || "gemini") as AIProviderId;
  if (!AI_QUALITY_TASKS.includes(task as AITask)) {
    throw new Error("Pass --task=<" + AI_QUALITY_TASKS.join("|") + ">; use one task per benchmark run.");
  }
  if (!["gemini", "groq", "cloudflare"].includes(provider)) throw new Error("Choose gemini, groq, or cloudflare.");
  const recoveryProbes = Number(values.get("recovery-probes") ?? "4");
  if (!Number.isSafeInteger(recoveryProbes) || recoveryProbes < 3 || recoveryProbes > 10) {
    throw new Error("--recovery-probes must be an integer from 3 to 10.");
  }
  return {
    task: task as AITask, provider, model: values.get("model"),
    recoveryProbes, dryRun: values.get("dry-run") === "true",
  };
}

function pricingFor(provider: AIProviderId, model: string): Pricing | null {
  const raw = process.env.AI_QUALITY_PRICING_JSON;
  if (!raw) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("AI_QUALITY_PRICING_JSON must be valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI_QUALITY_PRICING_JSON must be an object keyed by provider/model.");
  }
  const entry = (parsed as Record<string, unknown>)[provider + "/" + model];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const row = entry as Record<string, unknown>;
  const input = row.inputUsdPer1MTokens;
  const output = row.outputUsdPer1MTokens;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0 ||
      typeof output !== "number" || !Number.isFinite(output) || output < 0) {
    throw new Error("Pricing for " + provider + "/" + model + " must contain non-negative input/output USD per 1M token rates.");
  }
  return { inputUsdPer1MTokens: input, outputUsdPer1MTokens: output };
}

function usageCost(usage: { inputTokens: number; outputTokens: number; providerCostUsd?: number }, pricing: Pricing | null): number | null {
  if (typeof usage.providerCostUsd === "number" && Number.isFinite(usage.providerCostUsd) && usage.providerCostUsd >= 0) {
    return usage.providerCostUsd;
  }
  if (!pricing) return null;
  return (usage.inputTokens * pricing.inputUsdPer1MTokens +
    usage.outputTokens * pricing.outputUsdPer1MTokens) / 1_000_000;
}

function contextFor(
  task: AITask,
  onProviderAttempt?: (attempt: AIProviderAttempt) => void,
): AIRequestContext {
  const deadlineAt = Date.now() + 45_000;
  return {
    task,
    stage: task === "workflow_generation" ? "business_outcome" : undefined,
    operationId: randomUUID(),
    timeoutMs: 16_000,
    deadlineAt,
    attemptBudget: { remainingProviderAttempts: 4, totalProviderAttempts: 0, deadlineAt },
    onProviderAttempt,
  };
}

function modelEnvironment(env: Record<string, string | undefined>, provider: AIProviderId, model: string) {
  const key = provider === "gemini" ? "GEMINI_AI_MODEL"
    : provider === "groq" ? "GROQ_AI_MODEL" : "CLOUDFLARE_AI_MODEL";
  return {
    ...env,
    [key]: model,
    NODE_ENV: "test",
    AI_PRIMARY_PROVIDER: provider,
    AI_AUTO_FALLBACK_ENABLED: "false",
    AI_FAILOVER_ORDER: "",
    AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION: "false",
  };
}

async function invokeActualBusinessOutcome(
  gateway: ReturnType<typeof createAIGateway>,
  benchmarkCase: AIQualityCase,
  context: AIRequestContext,
) {
  const nodeCatalog = getExecutableNodeCatalog();
  let usage: import("../lib/ai/types").AIUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const promptBudgetMeasurements: Array<Record<string, unknown>> = [];
  const onPromptMeasure = (measurement: {
    pass: string;
    systemPromptBytes: number;
    requestBudgets: Array<Record<string, unknown>>;
    fitsAtLeastOneModel: boolean;
  }) => {
    if (promptBudgetMeasurements.length < 40) promptBudgetMeasurements.push(measurement);
  };
  const deadlineAt = context.deadlineAt ?? Date.now() + 45_000;
  const sharedContext: AIRequestContext = {
    ...context,
    deadlineAt,
    attemptBudget: context.attemptBudget ?? {
      remainingProviderAttempts: 4,
      totalProviderAttempts: 0,
      deadlineAt,
    },
  };
  const gatewayGenerateStructured = async (request: {
    task: "workflow_generation" | "workflow_schema_repair";
    stage: "business_outcome" | "schema_repair";
    systemPrompt: string;
    prompt: string;
  }) => {
    const generated = await gateway.generateStructured({
      systemPrompt: request.systemPrompt,
      prompt: request.prompt,
      maxOutputTokens: 2_200,
      ...(request.task === "workflow_generation" ? {
        schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA,
        validate: (value, provider) => validateWorkflowPlannerEnvelope(value, "registry", provider || "gemini"),
      } : {}),
    }, {
      ...sharedContext,
      task: request.task,
      stage: request.stage,
    });
    usage = {
      inputTokens: usage.inputTokens + generated.usage.inputTokens,
      outputTokens: usage.outputTokens + generated.usage.outputTokens,
      totalTokens: usage.totalTokens + generated.usage.totalTokens,
    };
    return {
      parsed: generated.output,
      modelUsed: generated.model,
      fallbackUsed: generated.fallbackUsed,
      usage: generated.usage,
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
    onProviderAttempt: () => undefined,
    gatewayGenerateStructured,
    getRequestBudgets,
    onPromptMeasure,
  });
  if ((result as { requiresSchemaRepair?: boolean }).requiresSchemaRepair === true) {
    type BenchmarkRegistryStep = {
      id: string;
      nodeId: string;
      operationId: string;
      kind: "trigger" | "action";
      input: Record<string, unknown>;
    };
    const plannedSteps = result.registrySteps as BenchmarkRegistryStep[];
    const repairs = await repairRegistryStepInputs({
      prompt: benchmarkCase.prompt,
      invalidSteps: plannedSteps.map((step: BenchmarkRegistryStep) => ({
        ...step,
        validationIssues: [{ path: "", code: "schema_completion_required" }],
      })),
      nodeCatalog,
      onProviderAttempt: () => undefined,
      gatewayGenerateStructured,
      getRequestBudgets,
      onPromptMeasure,
    });
    const repairsById = new Map((repairs as Array<{ id: string; input: Record<string, unknown> }>)
      .map((repair) => [repair.id, repair.input] as const));
    if (repairsById.size !== plannedSteps.length ||
        plannedSteps.some((step: BenchmarkRegistryStep) => !repairsById.has(step.id))) {
      throw new Error("AI_SCHEMA_REPAIR_INVALID_RESPONSE");
    }
    for (const step of plannedSteps) {
      step.input = repairsById.get(step.id)!;
    }
  }
  if (!("registrySteps" in result) || !Array.isArray(result.registrySteps)) {
    throw new Error("AI_BENCHMARK_PLANNER_DID_NOT_RETURN_REGISTRY_STEPS");
  }
  const validated = validateRegisteredSteps(result.registrySteps);
  if (!validated.steps || validated.steps.length !== result.registrySteps.length) {
    throw new Error("AI_BENCHMARK_REGISTERED_STEP_VALIDATION_FAILED");
  }
  return {
    output: { registrySteps: result.registrySteps, edges: result.edges },
    usage: {
      inputTokens: usage.inputTokens || result.providerUsage?.inputTokens || 0,
      outputTokens: usage.outputTokens || result.providerUsage?.outputTokens || 0,
      totalTokens: usage.totalTokens || result.providerUsage?.totalTokens || 0,
    },
    model: result.providerModelUsed,
    fallbackUsed: result.providerFallbackUsed,
    promptBudgetMeasurements,
  };
}

async function invokeProvider(provider: AIProvider, model: string, benchmarkCase: AIQualityCase, context: AIRequestContext) {
  if (benchmarkCase.mode === "text") {
    return provider.generateText({
      model, systemPrompt: benchmarkCase.systemPrompt, prompt: benchmarkCase.prompt, temperature: 0,
      maxOutputTokens: 700,
    }, context);
  }
  if (benchmarkCase.mode === "tools") {
    return provider.generateWithTools({
      model, systemPrompt: benchmarkCase.systemPrompt, prompt: benchmarkCase.prompt,
      tools: benchmarkCase.tools ?? [], toolChoice: "required", temperature: 0, maxOutputTokens: 700,
    }, context);
  }
  const request: AIStructuredRequest<Record<string, unknown>> = {
    model, systemPrompt: benchmarkCase.systemPrompt, prompt: benchmarkCase.prompt,
    schema: { type: "object" }, temperature: 0, maxOutputTokens: 900,
    validate: (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AI_BENCHMARK_OUTPUT_NOT_OBJECT");
      return value as Record<string, unknown>;
    },
  };
  return provider.generateStructured(request, context);
}

async function invokeGateway(gateway: ReturnType<typeof createAIGateway>, benchmarkCase: AIQualityCase, context: AIRequestContext) {
  if (benchmarkCase.task === "workflow_generation") {
    return invokeActualBusinessOutcome(gateway, benchmarkCase, context);
  }
  if (benchmarkCase.mode === "text") {
    return gateway.generateText({
      systemPrompt: benchmarkCase.systemPrompt, prompt: benchmarkCase.prompt, temperature: 0, maxOutputTokens: 700,
    }, context);
  }
  if (benchmarkCase.mode === "tools") {
    return gateway.generateWithTools({
      systemPrompt: benchmarkCase.systemPrompt, prompt: benchmarkCase.prompt,
      tools: benchmarkCase.tools ?? [], toolChoice: "required", temperature: 0, maxOutputTokens: 700,
    }, context);
  }
  return gateway.generateStructured({
    systemPrompt: benchmarkCase.systemPrompt, prompt: benchmarkCase.prompt,
    schema: { type: "object" }, temperature: 0, maxOutputTokens: 900,
    validate: (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AI_BENCHMARK_OUTPUT_NOT_OBJECT");
      return value as Record<string, unknown>;
    },
  }, context);
}

async function runObservation(
  provider: AIProvider, model: string, benchmarkCase: AIQualityCase,
  env: Record<string, string | undefined>,
): Promise<BenchmarkObservation> {
  const started = Date.now();
  let observedAttempts = 0;
  let totalAttemptCostUsd = 0;
  let unknownAttemptCost = false;
  const onProviderAttempt = (attempt: AIProviderAttempt) => {
    observedAttempts += 1;
    try {
      // Price the actual model used on each attempt, including backup models.
      const attemptPricing = pricingFor(attempt.provider ?? provider.id, attempt.model);
      const cost = benchmarkAttemptCost(attempt, attemptPricing);
      if (cost === null) unknownAttemptCost = true;
      else totalAttemptCostUsd += cost;
    } catch {
      // Missing or malformed pricing must not understate provider spend.
      unknownAttemptCost = true;
    }
  };
  const measuredCost = (
    fallbackUsage?: { inputTokens: number; outputTokens: number; providerCostUsd?: number },
  ): number | null => {
    if (unknownAttemptCost) return null;
    if (observedAttempts > 0) return totalAttemptCostUsd;
    // Compatibility fallback for providers that return usage but omit callbacks.
    // A local preflight failure with no provider request is a zero-cost sample.
    return fallbackUsage
      ? usageCost(fallbackUsage, pricingFor(provider.id, model))
      : 0;
  };
  try {
    let result: { output: unknown; usage: { inputTokens: number; outputTokens: number; providerCostUsd?: number } };
    if (benchmarkCase.task === "workflow_generation") {
      const probeEnv = modelEnvironment(env, provider.id, model);
      const registry = new AIProviderRegistry();
      registry.register(provider);
      const gateway = createAIGateway(
        registry, probeEnv, new InMemoryCircuitBreakerStore(), noQualificationStore,
      );
      result = await invokeActualBusinessOutcome(
        gateway, benchmarkCase, contextFor("workflow_generation", onProviderAttempt),
      );
    } else {
      result = await invokeProvider(
        provider, model, benchmarkCase, contextFor(benchmarkCase.task, onProviderAttempt),
      );
    }
    const grade = benchmarkCase.grade(result.output);
    return {
      ...grade,
      latencyMs: Math.max(0, Date.now() - started),
      costUsd: measuredCost(result.usage),
    };
  } catch {
    return {
      schemaValid: benchmarkCase.mode === "text" ? null : false,
      taskCorrect: false,
      ...(benchmarkCase.task === "workflow_generation" ? { workflowGraphCorrectness: false } : {}),
      ...(benchmarkCase.task === "agent_tool_calling" ? { toolCallAccuracy: false } : {}),
      latencyMs: Math.max(0, Date.now() - started),
      costUsd: measuredCost(),
    };
  }
}

function faultOnce(provider: AIProvider): AIProvider {
  let shouldFail = true;
  const inject = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (shouldFail) {
      shouldFail = false;
      throw new AIProviderError({
        provider: provider.id, code: "AI_PROVIDER_OVERLOADED", status: 503,
        message: "Controlled benchmark fault injection: transient overload.",
      });
    }
    return operation();
  };
  return {
    id: provider.id, capabilities: provider.capabilities, isConfigured: () => provider.isConfigured(),
    generateText: (request: AITextRequest, context: AIRequestContext) =>
      inject(() => provider.generateText(request, context)),
    generateStructured: <T>(request: AIStructuredRequest<T>, context: AIRequestContext) =>
      inject(() => provider.generateStructured(request, context)),
    generateWithTools: (request: AIToolRequest, context: AIRequestContext) =>
      inject(() => provider.generateWithTools(request, context)),
  };
}

async function runRecoveryProbe(
  provider: AIProvider, model: string, benchmarkCase: AIQualityCase, env: Record<string, string | undefined>,
): Promise<boolean> {
  const registry = new AIProviderRegistry();
  registry.register(faultOnce(provider));
  const modelVariable = provider.id === "gemini" ? "GEMINI_AI_MODEL" : provider.id === "groq" ? "GROQ_AI_MODEL" : "CLOUDFLARE_AI_MODEL";
  const probeEnv = {
    ...env, [modelVariable]: model, NODE_ENV: "test", AI_PRIMARY_PROVIDER: provider.id, AI_FAILOVER_ORDER: "",
    AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION: "false",
    AI_CIRCUIT_FAILURE_THRESHOLD: "5",
  };
  const gateway = createAIGateway(
    registry, probeEnv, new InMemoryCircuitBreakerStore(), noQualificationStore,
  );
  try {
    await invokeGateway(gateway, benchmarkCase, contextFor(benchmarkCase.task));
    return true;
  } catch {
    // Cloudflare deliberately has no same-request retry. Probe recovery is a
    // separate operation so the user-facing workflow deadline is preserved.
    if (provider.id !== "cloudflare") return false;
  }
  try {
    await invokeGateway(gateway, benchmarkCase, contextFor(benchmarkCase.task));
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  try {
    const cli = parseCli(process.argv.slice(2));
    const env = process.env as Record<string, string | undefined>;
    const defaultModel = cli.provider === "gemini" ? "gemini-3.8-flash"
      : cli.provider === "groq" ? "openai/gpt-oss-120b"
        : "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const selectedModel = cli.model || (cli.provider === "gemini" ? env.GEMINI_AI_MODEL
      : cli.provider === "groq" ? env.GROQ_AI_MODEL : env.CLOUDFLARE_AI_MODEL) || defaultModel;
    const benchmarkEnv = modelEnvironment(env, cli.provider, selectedModel);
    const registry = createDefaultAIProviderRegistry(benchmarkEnv);
    const routes = routeAIRequests(cli.task, registry, benchmarkEnv);
    const route = routes.find((candidate) => candidate.provider.id === cli.provider);
    if (!route || !route.provider.isConfigured()) throw new Error("Selected provider is not configured for this task.");
    const model = cli.model || route.primaryModel;
    if (!/^[a-zA-Z0-9@._:/-]{1,100}$/.test(model)) throw new Error("Invalid model identifier.");
    const cases = getAIQualityCases(cli.task);
    if (cases.length < 20) throw new Error("The task dataset must contain at least 20 cases before qualification.");
    const pricing = pricingFor(cli.provider, model);
    const observations: BenchmarkObservation[] = [];
    for (const benchmarkCase of cases) {
      observations.push(await runObservation(route.provider, model, benchmarkCase, benchmarkEnv));
    }
    for (let i = 0; i < cli.recoveryProbes; i += 1) {
      const recovered = await runRecoveryProbe(route.provider, model, cases[i % cases.length], env);
      observations.push({
        schemaValid: null, taskCorrect: false, latencyMs: 0, costUsd: null,
        recoveryProbeSucceeded: recovered,
      });
    }
    const qualification = qualifyBenchmark(cli.task, observations, benchmarkDatasetSha256(cases));
    const result = {
      provider: cli.provider, model, task: cli.task, benchmarkVersion: qualification.benchmarkVersion,
      datasetSha256: qualification.datasetSha256, sampleCount: cases.length,
      recoverySampleCount: qualification.recoverySampleCount, metrics: qualification.metrics,
      eligible: qualification.eligible, reasons: qualification.reasons,
      pricingSource: pricing ? "AI_QUALITY_PRICING_JSON" : "provider-reported-cost-only",
      persisted: false,
    };
    if (!cli.dryRun) {
      const supabaseUrl = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || env.CODED_SUPABASE_URL;
      const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY ||
        env.CODED_SUPABASE_SERVICE_ROLE_KEY || env.CODED_SUPABASE_SECRET_KEY;
      if (!supabaseUrl || !serviceRoleKey) {
        throw new Error("A Supabase URL and service-role key are required in the secure benchmark environment. Use --dry-run for evaluation without persistence.");
      }
      const saved = await new SupabaseAIModelQualityStore().recordEvaluation({
        provider: cli.provider, model, task: cli.task, benchmarkVersion: qualification.benchmarkVersion,
        datasetSha256: qualification.datasetSha256, sampleCount: cases.length,
        recoverySampleCount: qualification.recoverySampleCount,
        metrics: qualification.metrics, thresholds: qualification.thresholds,
      });
      Object.assign(result, { eligible: saved.eligible, reasons: saved.reasons, persisted: true });
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (!result.eligible) process.exitCode = 2;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : "AI benchmark failed.") + "\n");
    process.exitCode = 1;
  }
}

void main();
