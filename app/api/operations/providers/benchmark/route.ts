import { NextResponse, type NextRequest } from "next/server";
import { createHash, randomUUID } from "node:crypto";
import { getAIProviderManagerAccess } from "@/lib/ai/provider-admin";
import { buildWorkspaceAIProviderEnvironment, getWorkspaceAIProviderCredentials } from "@/lib/ai/workspace-provider-credentials";
import { createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { createAIGateway } from "@/lib/ai/gateway";
import { SupabaseCircuitBreakerStore } from "@/lib/ai/circuit-breaker";
import { generateWorkflow, repairRegistryStepInputs } from "@/lib/workflows/ai-workflow-generator.cjs";
import { getExecutableNodeCatalog } from "@/nodes/registry";
import { validateRegisteredSteps } from "@/nodes/validate-steps";
import { validateWorkflowPlannerEnvelope, WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } from "@/lib/ai/validation/workflow-schema";
import { getAIQualityCases } from "@/lib/ai/quality/benchmark-dataset";
import { recordAIProviderCreditLifecycle } from "@/lib/ai/observability/provider-health";
import type { AIModelQualityStore } from "@/lib/ai/quality/types";
import type { AIProviderAttempt, AIProviderId, AIUsage } from "@/lib/ai/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const headers = { "Cache-Control": "private, no-store" };

const noQualificationStore: AIModelQualityStore = {
  listEligibleModels: async () => [],
  recordEvaluation: async () => ({ eligible: false, reasons: ["smoke_test_does_not_qualify_models"] }),
};

type BillingMode = "byok" | "rexnora_credits";
const providers = new Set<AIProviderId>(["groq", "cloudflare"]);

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers });
}

export async function POST(request: NextRequest) {
  const access = await getAIProviderManagerAccess();
  if (!access.ok) return json({ error: access.message }, access.status);

  let body: unknown;
  try { body = await request.json(); } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }
  const input = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown> : {};
  const provider = input.provider;
  const billingMode = input.billingMode;
  const caseIndex = input.caseIndex ?? 0;
  if (typeof provider !== "string" || !providers.has(provider as AIProviderId)) {
    return json({ error: "Choose Groq or Cloudflare." }, 400);
  }
  if (billingMode !== "byok" && billingMode !== "rexnora_credits") {
    return json({ error: "Choose BYOK or Rexnora credits." }, 400);
  }
  if (!Number.isSafeInteger(caseIndex) || Number(caseIndex) < 0 || Number(caseIndex) >= 20) {
    return json({ error: "The Business outcome sample index must be between 0 and 19." }, 400);
  }

  const workspaceId = access.workspace.id;
  const credentials = await getWorkspaceAIProviderCredentials(workspaceId);
  if (billingMode === "byok" &&
      (!credentials.status[provider as AIProviderId].verified || !credentials.credentials[provider as AIProviderId])) {
    return json({
      success: false, provider, billingMode,
      errorCode: "AI_PROVIDER_CREDENTIAL_NOT_VERIFIED",
      error: "This workspace key must pass Test connection before the BYOK Business outcome test can use it.",
      customerCreditsCharged: 0,
    }, 409);
  }

  const baseEnv = buildWorkspaceAIProviderEnvironment(process.env, billingMode, credentials);
  const env = {
    ...baseEnv,
    NODE_ENV: "production",
    AI_PRIMARY_PROVIDER: provider,
    AI_AUTO_FALLBACK_ENABLED: "false",
    AI_FAILOVER_ORDER: "",
    AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION: "false",
  };
  const registry = createDefaultAIProviderRegistry(env);
  const adapter = registry.get(provider as AIProviderId);
  if (!adapter?.isConfigured()) {
    return json({
      success: false, provider, billingMode,
      errorCode: "AI_NOT_CONFIGURED",
      error: billingMode === "byok"
        ? "The saved workspace provider credential is not available."
        : "Rexnora-managed credentials for this provider are not configured in staging.",
      customerCreditsCharged: 0,
    }, 409);
  }

  const operationId = randomUUID();
  const sample = getAIQualityCases("workflow_generation")[Number(caseIndex)];
  const requestFingerprint = createHash("sha256").update(JSON.stringify({
    provider, billingMode, sample: sample.id, prompt: sample.prompt,
  })).digest("hex");
  let reservationCreated = false;
  let reservationReleased = false;
  let reservationConsumed = false;
  let releaseError = false;
  let responseBody: Record<string, unknown> | null = null;
  let responseStatus = 200;
  const releaseReason = "business_outcome_smoke_test";
  let latestAttempt: AIProviderAttempt | undefined;
  let resultModel = "";
  let resultUsage: AIUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let providerFallbackUsed = false;
  const promptBudgetMeasurements: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();

  try {
    if (billingMode === "rexnora_credits") {
      const { data, error } = await access.supabase.rpc("reserve_ai_generation_usage", {
        p_workspace_id: workspaceId,
        p_operation_id: operationId,
        p_request_fingerprint: requestFingerprint,
      });
      if (error) {
        return json({
          success: false, provider, billingMode, operationId,
          errorCode: "AI_USAGE_METERING_UNAVAILABLE",
          error: "The test could not safely reserve a temporary credit hold. No AI provider request was sent.",
          customerCreditsCharged: 0,
        }, 503);
      }
      if (!data?.allowed) {
        return json({
          success: false, provider, billingMode, operationId,
          errorCode: "AI_CREDIT_LIMIT_REACHED",
          error: "The workspace cannot authorize a temporary smoke-test hold. No provider request was sent.",
          customerCreditsCharged: 0,
        }, 402);
      }
      reservationCreated = true;
    }

    const circuitScopeKey = billingMode === "byok" ? workspaceId : "platform";
    const gateway = createAIGateway(
      registry,
      env,
      new SupabaseCircuitBreakerStore(circuitScopeKey),
      noQualificationStore,
      circuitScopeKey,
    );
    const nodeCatalog = getExecutableNodeCatalog();
    const deadlineAt = startedAt + 50_000;
    const attemptBudget = {
      remainingProviderAttempts: 4,
      totalProviderAttempts: 0,
      deadlineAt,
    };
    const sharedContext = {
      task: "workflow_generation" as const,
      stage: "business_outcome" as const,
      operationId,
      timeoutMs: 16_000,
      deadlineAt,
      attemptBudget,
    };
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
        ...(requestArgs.task === "workflow_generation" ? {
          schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA,
          validate: (value, selectedProvider) => validateWorkflowPlannerEnvelope(
            value, "registry", selectedProvider || (provider as AIProviderId),
          ),
        } : {}),
      }, {
        ...sharedContext,
        task: requestArgs.task,
        stage: requestArgs.stage,
        onProviderAttempt: (attempt) => { latestAttempt = attempt; },
      });
      resultModel = response.model;
      providerFallbackUsed = providerFallbackUsed || response.fallbackUsed;
      resultUsage = {
        inputTokens: resultUsage.inputTokens + response.usage.inputTokens,
        outputTokens: resultUsage.outputTokens + response.usage.outputTokens,
        totalTokens: resultUsage.totalTokens + response.usage.totalTokens,
      };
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
    const onPromptMeasure = (measurement: {
      pass: string;
      systemPromptBytes: number;
      requestBudgets: Array<Record<string, unknown>>;
      fitsAtLeastOneModel: boolean;
    }) => {
      if (promptBudgetMeasurements.length < 40) promptBudgetMeasurements.push(measurement);
    };

    const generated = await generateWorkflow({
      prompt: sample.prompt,
      nodeCatalog,
      mode: "registry",
      onProviderAttempt: (attempt: AIProviderAttempt) => { latestAttempt = attempt; },
      gatewayGenerateStructured,
      getRequestBudgets,
      onPromptMeasure,
    });
    if ((generated as { requiresSchemaRepair?: boolean }).requiresSchemaRepair === true) {
      type SmokeRegistryStep = {
        id: string;
        nodeId: string;
        operationId: string;
        kind: "trigger" | "action";
        input: Record<string, unknown>;
      };
      const plannedSteps = generated.registrySteps as SmokeRegistryStep[];
      const repairs = await repairRegistryStepInputs({
        prompt: sample.prompt,
        invalidSteps: plannedSteps.map((step: SmokeRegistryStep) => ({
          ...step,
          validationIssues: [{ path: "", code: "schema_completion_required" }],
        })),
        nodeCatalog,
        onProviderAttempt: (attempt: AIProviderAttempt) => { latestAttempt = attempt; },
        gatewayGenerateStructured,
        getRequestBudgets,
        onPromptMeasure,
      });
      const repairsById = new Map((repairs as Array<{ id: string; input: Record<string, unknown> }>)
        .map((repair) => [repair.id, repair.input] as const));
      if (repairsById.size !== plannedSteps.length ||
          plannedSteps.some((step: SmokeRegistryStep) => !repairsById.has(step.id))) {
        throw new Error("AI_SCHEMA_REPAIR_INVALID_RESPONSE");
      }
      for (const step of plannedSteps) {
        step.input = repairsById.get(step.id)!;
      }
    }

    if (!("registrySteps" in generated) || !Array.isArray(generated.registrySteps)) {
      throw new Error("AI_UNSAFE_WORKFLOW");
    }
    const validated = validateRegisteredSteps(generated.registrySteps);
    if (!validated.steps || validated.steps.length !== generated.registrySteps.length) {
      const reason = !validated.error ? "registered_step_validation_failed"
        : validated.error.includes("Unknown registry operation") ? "unknown_registry_operation"
          : validated.error.startsWith("Invalid input for registry step") ? "invalid_registered_input"
            : validated.error.includes("exactly one trigger") ? "invalid_trigger_topology"
              : validated.error.includes("unique IDs") ? "invalid_step_shape"
                : "registered_step_validation_failed";
      const failure = new Error("AI_UNSAFE_WORKFLOW") as Error & { code: string; providerReason: string };
      failure.code = "AI_UNSAFE_WORKFLOW";
      failure.providerReason = reason;
      throw failure;
    }
    if (!Array.isArray(generated.edges) || generated.edges.length > 90) {
      throw new Error("AI_UNSAFE_WORKFLOW");
    }

    responseBody = {
      success: true,
      provider,
      model: resultModel || generated.providerModelUsed,
      billingMode,
      credentialSource: billingMode === "byok" ? "workspace" : "rexnora",
      sampleId: sample.id,
      durationMs: Date.now() - startedAt,
      stepsValidated: validated.steps.length,
      edgeCount: generated.edges.length,
      graphValidated: true,
      promptBudgetMeasurements,
      fallbackUsed: providerFallbackUsed,
      usage: {
        inputTokens: resultUsage.inputTokens,
        outputTokens: resultUsage.outputTokens,
        totalTokens: resultUsage.totalTokens,
      },
      customerCreditsCharged: 0,
      reservationReleased: false,
      saved: false,
      activated: false,
      executed: false,
      note: "This is one real Business outcome planner smoke test. It does not save, activate, execute, or qualify a model. Credits-mode reservations are released even when the provider succeeds.",
    };
  } catch (caught) {
    const error = caught && typeof caught === "object" ? caught as Record<string, unknown> : {};
    responseBody = {
      success: false,
      provider,
      model: resultModel || (typeof error.providerModel === "string" ? error.providerModel : undefined),
      promptBudgetMeasurements,
      billingMode,
      credentialSource: billingMode === "byok" ? "workspace" : "rexnora",
      sampleId: sample.id,
      durationMs: Date.now() - startedAt,
      errorCode: typeof error.code === "string" ? error.code : caught instanceof Error ? caught.message : "AI_PROVIDER_ERROR",
      providerStatus: Number.isSafeInteger(error.providerStatus) ? error.providerStatus : undefined,
      providerParam: typeof error.providerParam === "string" ? error.providerParam : latestAttempt?.providerParam,
      providerMessageCode: typeof error.providerMessageCode === "string" ? error.providerMessageCode : latestAttempt?.providerMessageCode,
      providerMessageCategory: typeof error.providerMessageCategory === "string" ? error.providerMessageCategory : latestAttempt?.providerMessageCategory,
      providerReason: typeof error.providerReason === "string" ? error.providerReason : latestAttempt?.providerReason,
      providerType: typeof error.providerType === "string" ? error.providerType : latestAttempt?.providerType,
      providerRequestId: typeof error.providerRequestId === "string" ? error.providerRequestId : latestAttempt?.providerRequestId,
      requestBytes: latestAttempt?.requestBytes,
      estimatedInputTokens: latestAttempt?.estimatedInputTokens,
      contextWindowTokens: latestAttempt?.contextWindowTokens,
      maxSafeInputTokens: latestAttempt?.maxSafeInputTokens,
      stage: "business_outcome",
      customerCreditsCharged: 0,
      saved: false,
      activated: false,
      executed: false,
    };
  } finally {
    if (reservationCreated && !reservationConsumed) {
      const { data, error } = await access.supabase.rpc("release_ai_generation_usage", {
        p_workspace_id: workspaceId,
        p_operation_id: operationId,
        p_release_reason: releaseReason,
        p_provider_usage: [],
      });
      if (error) {
        releaseError = true;
      } else {
        const release = data && typeof data === "object" ? data as { released?: boolean; duplicate?: boolean; reason?: string } : {};
        reservationReleased = release.released === true || release.duplicate === true;
        reservationConsumed = release.reason === "already_consumed";
        if (reservationReleased && !reservationConsumed) {
          await recordAIProviderCreditLifecycle({
            workspaceId, provider: "platform", model: "credit-reservation",
            task: "workflow_generation", action: "rolled_back", credits: 1,
          });
        }
      }
    }
    if (reservationCreated && responseBody) {
      responseBody.reservationReleased = reservationReleased;
      responseBody.creditLedgerStatus = reservationReleased ? "released_verified" : "release_unverified";
      if (releaseError || (!reservationReleased && !reservationConsumed)) {
        responseBody.success = false;
        responseBody.errorCode = "AI_CREDIT_RESERVATION_RELEASE_FAILED";
        responseBody.error = "The provider test finished, but Rexnora could not verify release of its temporary credit hold. Do not retry this test until the workspace credit ledger is checked.";
        responseBody.customerCreditsCharged = 0;
        responseStatus = 503;
      } else if (reservationConsumed) {
        responseBody.success = false;
        responseBody.errorCode = "AI_CREDIT_RESERVATION_UNEXPECTEDLY_CONSUMED";
        responseBody.error = "The test reservation was unexpectedly consumed. The result is blocked pending credit-ledger inspection.";
        responseBody.customerCreditsCharged = 1;
        responseStatus = 503;
      }
    }
  }
  return json(responseBody ?? {
    success: false,
    provider,
    billingMode,
    errorCode: "AI_BENCHMARK_NO_RESULT",
    error: "The Business outcome test did not produce a result.",
    customerCreditsCharged: 0,
  }, responseStatus);
}
