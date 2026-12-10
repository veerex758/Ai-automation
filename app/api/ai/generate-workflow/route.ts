import { NextResponse, type NextRequest } from "next/server";
import { createHash, randomUUID } from "node:crypto";
import { createClient } from "@/lib/supabase/server";
import { generateWorkflow, repairRegistryStepInputs, MAX_PROMPT_LENGTH } from "@/lib/workflows/ai-workflow-generator.cjs";
import { getRequestId, logOperationalEvent } from "@/lib/observability/safe-log.cjs";
import { findOperation, getExecutableNodeCatalog } from "@/nodes/registry";
import { buildRegistrySteps } from "@/lib/workflows/build-registry-steps";
import { validateRegisteredSteps } from "@/nodes/validate-steps";
import { getUnsupportedRequestedCapabilities } from "@/lib/workflows/ai-request-capability-guard.cjs";
import conversationalBuilder from "@/lib/workflows/conversational-builder.cjs";
import { calculateGraphPositions } from "@/lib/workflows/graph-layout.cjs";
import { conditionOperatorToSetting, conditionValueToSetting } from "@/lib/workflows/condition-operators.cjs";
import { createAIGateway } from "@/lib/ai/gateway";
import { sanitizeProviderMessage } from "@/lib/ai/errors";

const { assessWorkflowFeasibility } = conversationalBuilder;
import { createWorkspaceAIGateway } from "@/lib/ai/workspace-gateway";
import { validateWorkflowPlannerEnvelope, WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } from "@/lib/ai/validation/workflow-schema";
import type { AIProviderAttempt, AIProviderId, AIRequestStage } from "@/lib/ai/types";
import { recordAIProviderAttemptMetric, recordAIProviderCreditLifecycle } from "@/lib/ai/observability/provider-health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_REAL_ESTATE_OUTCOME_LENGTH = 240;
const REAL_ESTATE_CRM_PROVIDERS = new Set(["pipedrive", "zoho_crm", "freshsales"]);
const IDEMPOTENCY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function configuredModelForProvider(provider?: AIProviderId): string | undefined {
  if (provider === "gemini") return (process.env.GEMINI_AI_MODEL || "gemini-3.8-flash").trim();
  if (provider === "groq") return (process.env.GROQ_AI_MODEL || "openai/gpt-oss-120b").trim();
  if (provider === "cloudflare") return (process.env.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast").trim();
  return undefined;
}


export async function POST(request: NextRequest) {
  let gatewayForRequest: ReturnType<typeof createAIGateway> | undefined;
  const requestId = getRequestId(request.headers.get("x-request-id"));
  const suppliedOperationId = request.headers.get("idempotency-key")?.trim() || "";
  const operationId = suppliedOperationId && IDEMPOTENCY_UUID.test(suppliedOperationId)
    ? suppliedOperationId.toLowerCase()
    : randomUUID();
  const invalidOperationId = Boolean(suppliedOperationId) && !IDEMPOTENCY_UUID.test(suppliedOperationId);
  const startedAt = Date.now();
  const pendingMetricWrites: Promise<void>[] = [];
  let releaseReservation: (() => Promise<{ released?: boolean; duplicate?: boolean; reason?: string }>) | null = null;
  let reservationConsumed = false;
  let latestSuccessfulProvider: AIProviderId | undefined;
  let latestSuccessfulModel = "";
  let latestAttemptProvider: AIProviderId | undefined;
  let latestAttemptModel = "";
  let providerAttemptObserver: ((attempt: AIProviderAttempt, task: "workflow_generation" | "workflow_schema_repair", stage: AIRequestStage) => void) | undefined;
  const aiAttemptBudget = {
    remainingProviderAttempts: 8,
    totalProviderAttempts: 0,
    deadlineAt: startedAt + 54_000,
  };
  const providerUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let diagnosticPrompt = "";
  const providerUsageByModel = new Map<string, {
    provider: "gemini" | "groq" | "cloudflare";
    model: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    providerCostUsd?: number;
    fallbackUsed: boolean;
  }>();
  const gatewayGenerateStructured = async (args: {
    task: "workflow_generation" | "workflow_schema_repair";
    stage: AIRequestStage;
    systemPrompt: string;
    prompt: string;
  }) => {
    if (!gatewayForRequest) throw new Error("AI_PROVIDER_SETTINGS_UNAVAILABLE");
    const result = await gatewayForRequest.generateStructured(
      {
        systemPrompt: args.systemPrompt,
        prompt: args.prompt,
        maxOutputTokens: 2200,
        ...(args.task === "workflow_generation"
          ? {
              schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA,
              validate: (value: unknown, provider) => {
                if (!provider) throw new Error("AI_PROVIDER_ID_MISSING");
                return validateWorkflowPlannerEnvelope(value, "registry", provider);
              },
            }
          : {}),
      },
      {
        task: args.task,
        stage: args.stage,
        operationId,
        signal: request.signal,
        timeoutMs: 16_000,
        deadlineAt: aiAttemptBudget.deadlineAt,
        attemptBudget: aiAttemptBudget,
        onProviderAttempt: (attempt) => providerAttemptObserver?.(attempt, args.task, args.stage),
      },
    );
    providerUsage.inputTokens += result.usage.inputTokens;
    providerUsage.outputTokens += result.usage.outputTokens;
    providerUsage.totalTokens += result.usage.totalTokens;
    return {
      parsed: result.output,
      modelUsed: result.model,
      fallbackUsed: result.fallbackUsed,
      usage: providerUsage,
    };
  };
  const getRequestBudgets = async (args: {
    systemPrompt: string;
    prompt: string;
    maxOutputTokens: number;
    task?: "workflow_generation" | "workflow_schema_repair";
  }) => {
    if (!gatewayForRequest) throw new Error("AI_PROVIDER_SETTINGS_UNAVAILABLE");
    const task = args.task ?? "workflow_generation";
    return gatewayForRequest.getRequestBudgets(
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
    logOperationalEvent({
      event: "workflow_generation_prompt_budget",
      requestId,
      operationId,
      route: "/api/ai/generate-workflow",
      outcome: measurement.fitsAtLeastOneModel ? "success" : "failure",
      stage: "planner_compaction",
      promptPass: measurement.pass,
      systemPromptBytes: measurement.systemPromptBytes,
      modelBudgets: measurement.requestBudgets,
    }, console.info);
  };
  const jsonResponse = (body: unknown, init?: ResponseInit) => {
    const response = NextResponse.json(body, init);
    response.headers.set("x-request-id", requestId);
    response.headers.set("x-operation-id", operationId);
    response.headers.set("Cache-Control", "no-store");
    return response;
  };
  try {
    if (invalidOperationId) {
      return jsonResponse({
        error: "The Idempotency-Key header must be a UUID. Reuse the same key only when retrying the same AI operation.",
        errorCode: "AI_IDEMPOTENCY_KEY_INVALID",
      }, { status: 400 });
    }
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return jsonResponse({ error: "Authentication required." }, { status: 401 });
    }

    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > 12000) {
      return jsonResponse({ error: "Request is too large. Shorten your workflow description." }, { status: 413 });
    }

    let body: unknown;
    try { body = await request.json(); } catch {
      return jsonResponse({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    if (!body || typeof body !== "object" || !("prompt" in body) || typeof body.prompt !== "string") {
      return jsonResponse({ error: "Describe the workflow you want to create." }, { status: 400 });
    }
    if (!body.prompt.trim()) return jsonResponse({ error: "Describe the workflow you want to create." }, { status: 400 });
    diagnosticPrompt = body.prompt;

    const starterType = "starterType" in body ? body.starterType : undefined;
    if (starterType !== undefined && starterType !== "real_estate") {
      return jsonResponse({ error: "The requested workflow starter is not supported." }, { status: 400 });
    }
    const requestedCrmProvider = "crmProvider" in body ? body.crmProvider : "pipedrive";
    if (starterType === "real_estate" &&
        (typeof requestedCrmProvider !== "string" || !REAL_ESTATE_CRM_PROVIDERS.has(requestedCrmProvider))) {
      return jsonResponse({ error: "Choose a supported CRM for the real-estate starter." }, { status: 400 });
    }

    const promptLimit = starterType === "real_estate" ? MAX_REAL_ESTATE_OUTCOME_LENGTH : MAX_PROMPT_LENGTH;
    if (body.prompt.trim().length > promptLimit) {
      const message = starterType === "real_estate"
        ? `Keep the business outcome to ${MAX_REAL_ESTATE_OUTCOME_LENGTH} characters or fewer.`
        : `Keep the description to ${MAX_PROMPT_LENGTH} characters or fewer.`;
      return jsonResponse({ error: message }, { status: 400 });
    }

    const { getOrCreateDefaultWorkspace } = await import("@/lib/supabase/workspace");
    const workspace = await getOrCreateDefaultWorkspace(supabase);
    const workspaceGateway = await createWorkspaceAIGateway(workspace.id);
    const providerSettings = workspaceGateway.settings;
    gatewayForRequest = workspaceGateway.gateway;

    const nodeCatalog = getExecutableNodeCatalog();
    const unsupportedCapabilities = getUnsupportedRequestedCapabilities(body.prompt, nodeCatalog);
    if (unsupportedCapabilities.length) {
      return jsonResponse({
        error: unsupportedCapabilities.map((issue) => issue.message).join(" "),
        errorCode: "AI_UNSUPPORTED_CAPABILITY",
        unsupportedCapabilities: unsupportedCapabilities.map((issue) => issue.capability),
      }, { status: 422 });
    }

    const requestFingerprint = createHash("sha256").update(JSON.stringify({
      prompt: body.prompt.trim(),
      starterType: starterType ?? null,
      crmProvider: starterType === "real_estate" ? requestedCrmProvider : null,
    })).digest("hex");
    if (providerSettings.billingMode === "rexnora_credits") {
    const { data: reservation, error: reservationError } = await supabase.rpc("reserve_ai_generation_usage", {
      p_workspace_id: workspace.id,
      p_operation_id: operationId,
      p_request_fingerprint: requestFingerprint,
    });
    if (reservationError) {
      if (String(reservationError.message || "").includes("idempotency key reused with different AI operation input")) {
        return jsonResponse({
          error: "This Idempotency-Key was already used for different AI input. Start a new request with a fresh key.",
          errorCode: "AI_IDEMPOTENCY_KEY_REUSED",
        }, { status: 409 });
      }
      return jsonResponse({
        error: "AI credit authorization is unavailable. No Rexnora AI credit was charged. Please retry.",
        errorCode: "AI_USAGE_METERING_UNAVAILABLE",
      }, { status: 503 });
    }
    if (!reservation?.allowed) {
      const reason = String(reservation?.reason || "");
      if (reason === "operation_in_progress" || reason === "already_consumed") {
        return jsonResponse({
          error: reason === "operation_in_progress"
            ? "This AI request is already processing. Do not start a second generation; retry with the same operation after it finishes."
            : "This logical AI request has already been completed. Start a new request to generate another draft.",
          errorCode: reason === "operation_in_progress" ? "AI_OPERATION_IN_PROGRESS" : "AI_OPERATION_ALREADY_COMPLETED",
          operationId,
        }, { status: 409 });
      }
      if (reason === "limit_reached" || reason === "subscription_inactive") {
        return jsonResponse({
          error: reason === "limit_reached"
            ? "Monthly AI generation limit reached. No Rexnora AI credit was charged."
            : "Your workspace subscription is not active. No Rexnora AI credit was charged.",
          errorCode: reason === "limit_reached" ? "AI_CREDIT_LIMIT_REACHED" : "AI_SUBSCRIPTION_INACTIVE",
        }, { status: 402 });
      }
      return jsonResponse({
        error: "AI credit authorization could not be completed. No Rexnora AI credit was charged. Please retry.",
        errorCode: "AI_USAGE_METERING_UNAVAILABLE",
      }, { status: 503 });
    }

    // This is a hold, not a billing event. The finally block releases it on every
    // early return/exception until validated output is atomically settled below.
    releaseReservation = async () => {
      const { data, error } = await supabase.rpc("release_ai_generation_usage", {
        p_workspace_id: workspace.id,
        p_operation_id: operationId,
        p_release_reason: "generation_not_settled",
        p_provider_usage: Array.from(providerUsageByModel.values()),
      });
      if (error) throw new Error("AI_CREDIT_RESERVATION_RELEASE_FAILED");
      const releaseResult = data && typeof data === "object"
        ? data as { released?: boolean; duplicate?: boolean; reason?: string }
        : {};
      if (releaseResult.reason === "already_consumed") {
        reservationConsumed = true;
        pendingMetricWrites.push(recordAIProviderCreditLifecycle({workspaceId:workspace.id,provider:"platform",model:"credit-reservation",task:"workflow_generation",action:"charged",credits:1}));
      }
      if (releaseResult.released === true && releaseResult.duplicate !== true) {
        pendingMetricWrites.push(recordAIProviderCreditLifecycle({workspaceId:workspace.id,provider:"platform",model:"credit-reservation",task:"workflow_generation",action:"rolled_back",credits:1}));
      }
      releaseReservation = null;
      return releaseResult;
    };
    }

    const onProviderAttempt = (attempt: AIProviderAttempt, task: "workflow_generation" | "workflow_schema_repair" = "workflow_generation", stage: AIRequestStage = "business_outcome") => {
      const provider = attempt.provider;
      if (!provider) {
        // The gateway normally attaches the selected provider to every attempt.
        // Never attribute an unknown attempt to a particular vendor.
        logOperationalEvent({
          event: "workflow_generation",
          requestId,
          operationId,
          route: "/api/ai/generate-workflow",
          outcome: "failure",
          errorCode: "AI_PROVIDER_ID_MISSING",
        }, console.error);
        return;
      }
      latestAttemptProvider = provider;
      latestAttemptModel = typeof attempt.model === "string" ? attempt.model : latestAttemptModel;
      if (typeof attempt.model === "string" &&
          Number.isSafeInteger(attempt.inputTokens) && Number(attempt.inputTokens) >= 0 &&
          Number.isSafeInteger(attempt.outputTokens) && Number(attempt.outputTokens) >= 0 &&
          Number.isSafeInteger(attempt.totalTokens) && Number(attempt.totalTokens) >= 0) {
        // Provider adapters report usage for every completed response, including
        // content that is rejected by structured-output validation before fallback.
        const usageKey = provider + "\\u0000" + attempt.model;
        const recordedUsage = providerUsageByModel.get(usageKey) ?? {
          provider,
          model: attempt.model,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          fallbackUsed: false,
        };
        recordedUsage.inputTokens += Number(attempt.inputTokens);
        recordedUsage.outputTokens += Number(attempt.outputTokens);
        recordedUsage.totalTokens += Number(attempt.totalTokens);
        if (typeof attempt.providerCostUsd === "number" &&
            Number.isFinite(attempt.providerCostUsd) && attempt.providerCostUsd >= 0) {
          recordedUsage.providerCostUsd = (recordedUsage.providerCostUsd || 0) + attempt.providerCostUsd;
        }
        recordedUsage.fallbackUsed ||= attempt.fallbackUsed === true;
        providerUsageByModel.set(usageKey, recordedUsage);
      }
      const status = Number(attempt.status);
      const failure = status >= 400 || Boolean(attempt.errorCode);
      pendingMetricWrites.push(recordAIProviderAttemptMetric({
        workspaceId: workspace.id, provider, model: attempt.model, task,
        outcome: failure ? "failure" : "success", statusCode: status >= 100 && status <= 599 ? status : null,
        latencyMs: attempt.durationMs ?? 0, fallbackUsed: attempt.fallbackUsed === true,
        schemaEvaluated: status >= 200 && status < 300 && !["AI_INVALID_RESPONSE", "AI_EMPTY_RESPONSE", "AI_SAFETY_REJECTED"].includes(attempt.errorCode || ""),
        schemaFailure: ["AI_INVALID_JSON", "AI_INVALID_OUTPUT", "AI_UNSAFE_WORKFLOW"].includes(attempt.errorCode || ""),
        inputTokens: attempt.inputTokens ?? 0, outputTokens: attempt.outputTokens ?? 0,
      }));
      const providerCode = attempt.errorCode ||
        (status === 429 ? "AI_RATE_LIMITED"
          : status === 401 || status === 403 ? "AI_PROVIDER_AUTH_ERROR"
          : status === 503 ? "AI_PROVIDER_OVERLOADED"
          : status >= 400 ? "AI_PROVIDER_ERROR" : undefined);
      if (!failure && status < 400) {
        latestSuccessfulProvider = provider;
        latestSuccessfulModel = typeof attempt.model === "string" ? attempt.model : latestSuccessfulModel;
      }
      logOperationalEvent({
        event: "workflow_generation", requestId, operationId, route: "/api/ai/generate-workflow",
        outcome: failure ? "failure" : "success",
        statusCode: Number.isSafeInteger(status) && status >= 400 ? status : failure ? 502 : 200,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(providerCode ? { errorCode: providerCode } : {}),
        provider,
        ...(typeof attempt.model === "string" ? { model: attempt.model } : {}),
        ...(Number.isSafeInteger(attempt.attempt) ? { providerAttempt: attempt.attempt } : {}),
        ...(Number.isSafeInteger(attempt.retryAfterMs) ? { retryAfterMs: attempt.retryAfterMs } : {}),
        providerStatus: status,
        ...(attempt.providerReason ? { providerReason: attempt.providerReason } : {}),
        ...(attempt.providerType ? { providerType: attempt.providerType } : {}),
        ...(attempt.providerParam ? { providerParam: attempt.providerParam } : {}),
        ...(attempt.providerMessageCategory ? { providerMessageCategory: attempt.providerMessageCategory } : {}),
        ...(attempt.providerMessageCode ? { providerMessageCode: attempt.providerMessageCode } : {}),
        ...(attempt.providerRequestId ? { providerRequestId: attempt.providerRequestId } : {}),
        stage,
        ...(Number.isSafeInteger(attempt.requestBytes) ? { requestBytes: attempt.requestBytes } : {}),
        ...(Number.isSafeInteger(attempt.maxRequestBytes) ? { maxRequestBytes: attempt.maxRequestBytes } : {}),
        ...(Number.isSafeInteger(attempt.estimatedInputTokens) ? { estimatedInputTokens: attempt.estimatedInputTokens } : {}),
        ...(Number.isSafeInteger(attempt.contextWindowTokens) ? { contextWindowTokens: attempt.contextWindowTokens } : {}),
        ...(Number.isSafeInteger(attempt.maxSafeInputTokens) ? { maxSafeInputTokens: attempt.maxSafeInputTokens } : {}),
        fallbackUsed: attempt.fallbackUsed === true,
      }, status >= 400 ? console.error : console.info);
    };
    providerAttemptObserver = onProviderAttempt;

    const result: Awaited<ReturnType<typeof generateWorkflow>> = await generateWorkflow({
      prompt: body.prompt,
      nodeCatalog,
      mode: "registry",
      starterType: starterType === "real_estate" ? starterType : undefined,
      crmProvider: starterType === "real_estate" ? requestedCrmProvider as string : undefined,
      onProviderAttempt,
      gatewayGenerateStructured,
      getRequestBudgets,
      onPromptMeasure,
    });
    if ("status" in result && result.status === "needs_clarification") {
      const questions = "clarificationQuestions" in result && Array.isArray(result.clarificationQuestions)
        ? result.clarificationQuestions.filter((question): question is string =>
            typeof question === "string" && question.trim().length >= 8 && question.trim().length <= 400)
        : [];
      if (questions.length < 1 || questions.length > 3) {
        return jsonResponse({ error: "The AI clarification response did not pass Rexnora's response validation.", errorCode: "AI_UNSAFE_WORKFLOW" }, { status: 422 });
      }
      return jsonResponse({
        status: "needs_clarification",
        clarificationQuestions: questions,
        saved: false,
        executed: false,
        rexnoraCreditCharged: false,
        message: "Rexnora needs one or more material details before it can safely prepare a workflow draft.",
      }, { status: 200 });
    }
    if (!("registrySteps" in result)) return jsonResponse({ error: "The AI provider did not return a registry-backed workflow plan." }, { status: 422 });
    let workflowFeasibility: ReturnType<typeof assessWorkflowFeasibility> | null = null;
    const registrySteps = result.registrySteps as Array<{
      id: string; nodeId: string; operationId: string; kind: "trigger" | "action"; input: unknown;
      [key: string]: unknown;
    }>;
    if (!Array.isArray(registrySteps) || registrySteps.length < 1 || registrySteps.length > 30) return jsonResponse({ error: "The generated plan did not pass registry validation." }, { status: 422 });
    const seen = new Set<string>();
    const invalidInputs: Array<{
      id: string; nodeId: string; operationId: string; kind: "trigger" | "action";
      input: Record<string, unknown>; validationIssues: Array<{ path: string; code: string }>;
    }> = [];
    for (let index = 0; index < registrySteps.length; index++) {
      const step = registrySteps[index];
      if (!step || typeof step.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(step.id) || seen.has(step.id) ||
          typeof step.nodeId !== "string" || typeof step.operationId !== "string" ||
          !["trigger", "action"].includes(String(step.kind)) ||
          !step.input || typeof step.input !== "object" || Array.isArray(step.input)) {
        return jsonResponse({ error: "The generated plan contains an invalid step envelope." }, { status: 422 });
      }
      seen.add(step.id);
      if ((index === 0 && step.kind !== "trigger") || (index > 0 && step.kind !== "action")) {
        return jsonResponse({ error: "A plan must start with one trigger followed by actions." }, { status: 422 });
      }
      const operation = findOperation(step.nodeId, step.operationId, step.kind);
      if (!operation) {
        return jsonResponse({
          error: "The AI planner selected " + step.nodeId + "." + step.operationId + ", which is not in Rexnora's executable node registry. No draft was saved and no AI credit was charged. Retry with registered integrations only.",
          errorCode: "AI_NODE_NOT_REGISTERED",
        }, { status: 422 });
      }
      const inputValidation = operation.inputSchema.safeParse(step.input);
      if (!inputValidation.success) {
        invalidInputs.push({
          id: step.id,
          nodeId: step.nodeId,
          operationId: step.operationId,
          kind: step.kind,
          input: step.input as Record<string, unknown>,
          validationIssues: inputValidation.error.issues.slice(0, 8).map((issue) => ({
            path: issue.path.map(String).join("."),
            code: issue.code,
          })),
        });
      }
    }

    // In the ID-only two-stage planner, the first pass deliberately omits
    // schemas. Always run the existing bounded schema-constrained completion
    // pass for those selected operations before accepting the graph.
    if ((result as { requiresSchemaRepair?: boolean }).requiresSchemaRepair === true) {
      for (const step of registrySteps) {
        if (!invalidInputs.some((entry) => entry.id === step.id)) {
          invalidInputs.push({
            id: step.id,
            nodeId: step.nodeId,
            operationId: step.operationId,
            kind: step.kind,
            input: step.input as Record<string, unknown>,
            validationIssues: [{ path: "", code: "schema_completion_required" }],
          });
        }
      }
    }

    // One bounded repair attempt is allowed only for schema-invalid inputs of
    // operations that are already present in the executable registry. Node IDs,
    // operation IDs, step count and graph edges remain immutable.
    if (invalidInputs.length) {
      let repairedInputs: Array<{ id: string; input: Record<string, unknown> }>;
      try {
        repairedInputs = await repairRegistryStepInputs({
          prompt: body.prompt,
          invalidSteps: invalidInputs,
          nodeCatalog,
          onProviderAttempt,
          gatewayGenerateStructured,
          getRequestBudgets,
          onPromptMeasure,
        }) as Array<{ id: string; input: Record<string, unknown> }>;
      } catch (repairError) {
        const status = repairError && typeof repairError === "object" && "providerStatus" in repairError
          ? Number((repairError as { providerStatus?: unknown }).providerStatus) : null;
        const rawCode = repairError && typeof repairError === "object" && "code" in repairError
          ? (repairError as { code?: unknown }).code : undefined;
        const code = typeof rawCode === "string" && /^AI_[A-Z0-9_]{1,80}$/.test(rawCode)
          ? rawCode : repairError instanceof Error && /^AI_[A-Z0-9_]{1,80}$/.test(repairError.message)
            ? repairError.message : "";
        const transient = (status !== null && [408, 429, 500, 502, 503, 504].includes(status)) ||
          ["AI_TIMEOUT", "AI_PROVIDER_UNAVAILABLE", "AI_REQUEST_TOO_LARGE", "AI_CONTEXT_TOO_LARGE", "AI_DEADLINE_EXCEEDED"].includes(code);
        if (transient || code) throw repairError;
        return jsonResponse({
          error: "The AI planner supplied invalid inputs for registered operations and its single schema-repair attempt did not produce a valid repair. No draft was saved and no AI credit was charged.",
          errorCode: "AI_NODE_INPUT_REPAIR_FAILED",
          invalidOperations: invalidInputs.map((step) => ({ stepId: step.id, nodeId: step.nodeId, operationId: step.operationId })),
        }, { status: 422 });
      }

      const repairsById = new Map(repairedInputs.map((repair) => [repair.id, repair.input]));
      if (repairsById.size !== invalidInputs.length || invalidInputs.some((step) => !repairsById.has(step.id))) {
        return jsonResponse({
          error: "The AI planner's schema repair did not return exactly the invalid operation inputs. No draft was saved and no AI credit was charged.",
          errorCode: "AI_NODE_INPUT_REPAIR_FAILED",
        }, { status: 422 });
      }
      for (const step of registrySteps) {
        const repairedInput = repairsById.get(step.id);
        if (!repairedInput) continue;
        const operation = findOperation(step.nodeId, step.operationId, step.kind);
        if (!operation) {
          return jsonResponse({ error: "A registry operation changed during schema repair. No draft was saved and no AI credit was charged.", errorCode: "AI_NODE_NOT_REGISTERED" }, { status: 422 });
        }
        const validation = operation.inputSchema.safeParse(repairedInput);
        if (!validation.success) {
          return jsonResponse({
            error: "The AI planner's single schema-repair attempt still returned invalid input for " + step.nodeId + "." + step.operationId + ". No draft was saved and no AI credit was charged.",
            errorCode: "AI_NODE_INPUT_INVALID",
            validationIssues: validation.error.issues.slice(0, 8).map((issue) => ({ path: issue.path.map(String).join("."), code: issue.code })),
          }, { status: 422 });
        }
        step.input = validation.data;
      }
    }
    let definition: { version: 1; nodes: Array<Record<string, unknown>>; edges?: Array<{ id: string; source: string; target: string; label: "next" | "true" | "false" }> };
    let executableSteps = registrySteps;
    const rawEdges = (result as { edges?: unknown }).edges;
    if (!Array.isArray(rawEdges)) return jsonResponse({ error: "The generated graph must include an explicit connection list." }, { status: 422 });
    {
      if (!Array.isArray(rawEdges) || rawEdges.length > 90) return jsonResponse({ error: "The generated graph has an invalid edge list." }, { status: 422 });
      const ids = new Set(registrySteps.map((step) => String((step as { id: string }).id)));
      const edgeIds = new Set<string>();
      const edges: Array<{ id: string; source: string; target: string; label: "next" | "true" | "false" }> = [];
      for (const candidate of rawEdges) {
        if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return jsonResponse({ error: "The generated graph contains an invalid connection." }, { status: 422 });
        const edge = candidate as Record<string, unknown>;
        if (typeof edge.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(edge.id) || edgeIds.has(edge.id) ||
            typeof edge.source !== "string" || !ids.has(edge.source) || typeof edge.target !== "string" || !ids.has(edge.target) ||
            edge.source === edge.target || !["next", "true", "false"].includes(String(edge.label))) {
          return jsonResponse({ error: "The generated graph contains an invalid connection." }, { status: 422 });
        }
        if (edge.label !== "next") {
          const source = registrySteps.find((step) => (step as { id: string }).id === edge.source) as { nodeId?: string; operationId?: string } | undefined;
          if (!source || source.nodeId !== "if" || source.operationId !== "evaluate") return jsonResponse({ error: "Only IF nodes can create true/false connections." }, { status: 422 });
        }
        edgeIds.add(edge.id);
        edges.push({ id: edge.id, source: edge.source, target: edge.target, label: edge.label as "next" | "true" | "false" });
      }
      const outgoing = new Map([...ids].map((id) => [id, edges.filter((edge) => edge.source === id)]));
      // Reject malformed topology before it reaches the canvas. Only registered
      // IF operations may branch; regular triggers/actions have one Next edge.
      for (const step of registrySteps as Array<{ id: string; nodeId: string; operationId: string }>) {
        const nodeEdges = outgoing.get(step.id) ?? [];
        const isCondition = step.nodeId === "if" && step.operationId === "evaluate";
        if (!isCondition && (nodeEdges.length > 1 || nodeEdges.some((edge) => edge.label !== "next"))) {
          return jsonResponse({ error: "The generated graph branches from a regular step. Only IF nodes may create True and False paths. Generate the draft again." }, { status: 422 });
        }
        if (isCondition && nodeEdges.length > 0 &&
            (nodeEdges.length !== 2 || nodeEdges.filter((edge) => edge.label === "true").length !== 1 || nodeEdges.filter((edge) => edge.label === "false").length !== 1)) {
          return jsonResponse({ error: "The generated IF node must have exactly one True path and one False path." }, { status: 422 });
        }
      }
      const visited = new Set<string>();
      const queue = [String((registrySteps[0] as { id: string }).id)];
      while (queue.length) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        for (const edge of outgoing.get(current) ?? []) queue.push(edge.target);
      }
      if (visited.size !== registrySteps.length) return jsonResponse({ error: "Every generated step must be connected to the workflow trigger." }, { status: 422 });
      for (const step of registrySteps as Array<{ id: string; nodeId: string; operationId: string; kind: "trigger" | "action"; input: Record<string, unknown> }>) {
        if (["if", "switch"].includes(step.nodeId)) {
          const branches = outgoing.get(step.id) ?? [];
          if (branches.length && (!branches.some((edge) => edge.label === "true") || !branches.some((edge) => edge.label === "false"))) {
            return jsonResponse({ error: "Every conditional node with downstream work must include true and false paths." }, { status: 422 });
          }
        }
      }
      const graphPositions = calculateGraphPositions(
        registrySteps as Array<{ id: string }>,
        edges,
      );
      const graphNodes = registrySteps.map((raw) => {
        const step = raw as { id: string; nodeId: string; operationId: string; kind: "trigger" | "action"; input: Record<string, unknown> };
        const provider = nodeCatalog.find((item) => item.id === step.nodeId);
        const operation = (step.kind === "trigger" ? provider?.triggers : provider?.actions)?.find((item) => item.id === step.operationId);
        const isCondition = step.nodeId === "if" && step.operationId === "evaluate";
        const conditionOperator = conditionOperatorToSetting(step.input.operator);
        const settings: Record<string, string> = step.kind === "trigger"
          ? { event: step.nodeId === "schedule" ? "schedule" : step.nodeId === "webhooks" ? "webhook" : "manual" }
          : isCondition
            ? { field: String(step.input.value ?? ""), operator: String(conditionOperator ?? ""), value: Object.prototype.hasOwnProperty.call(step.input, "compareTo") ? conditionValueToSetting(step.input.compareTo) : "" }
            : { provider: "internal", operation: "create_task" };
        const position = graphPositions.get(step.id) ?? { x: 160, y: 330 };
        return {
          id: step.id,
          type: step.kind === "trigger" ? "trigger" : isCondition ? "condition" : "action",
          title: operation?.name || provider?.name || step.operationId,
          description: operation?.description || provider?.name || "Registered workflow operation.",
          settings,
          registryNodeId: step.nodeId,
          registryOperationId: step.operationId,
          registryInput: step.input,
          position,
        };
      });
      definition = { version: 1, nodes: graphNodes, edges };
      let rebuilt: ReturnType<typeof buildRegistrySteps>;
      try {
        rebuilt = buildRegistrySteps({
          nodes: graphNodes.map((node) => ({
            id: String(node.id), type: node.type as "trigger" | "action" | "condition",
            title: String(node.title), settings: node.settings as Record<string, string>,
            registryNodeId: String(node.registryNodeId), registryOperationId: String(node.registryOperationId),
            registryInput: node.registryInput as Record<string, unknown>,
          })),
          edges,
        });
      } catch {
        return jsonResponse({ error: "The generated workflow graph could not be validated. Try describing the branches more clearly." }, { status: 422 });
      }
      const checked = validateRegisteredSteps(rebuilt);
      if (!checked.steps) return jsonResponse({ error: checked.error || "The generated graph did not pass registry validation." }, { status: 422 });
      executableSteps = checked.steps;
      workflowFeasibility = assessWorkflowFeasibility({ steps: executableSteps });
      if (!workflowFeasibility.feasible) {
        return jsonResponse({
          error: "This automation is currently too complex for Rexnora to build and run reliably as one workflow. No Rexnora AI credit was charged.",
          errorCode: "AI_WORKFLOW_TOO_COMPLEX",
          feasibility: workflowFeasibility,
        }, { status: 422 });
      }
    }
    if (providerSettings.billingMode === "rexnora_credits") {
    // Preserve the post-validation billing invariant. Every provider attempt and
    // schema repair shares operationId and the single reservation created above.
    const { data: usage, error: usageError } = await supabase.rpc("consume_ai_generation_usage", {
      p_workspace_id: workspace.id,
      p_operation_id: operationId,
      p_provider_usage: Array.from(providerUsageByModel.values()),
    });
    if (usageError) {
      try {
        const releaseResult = await releaseReservation?.();
        if (releaseResult?.reason !== "already_consumed") {
          if (releaseResult?.released === true || releaseResult?.reason === "already_released") {
            return jsonResponse({
              error: "AI usage settlement failed. The reservation was released and no customer AI credit was charged. Retry with the same operation key.",
              errorCode: "AI_USAGE_METERING_UNAVAILABLE",
              operationId,
            }, { status: 503 });
          }
          return jsonResponse({
            error: "Rexnora could not confirm whether this operation was settled. Reuse the same Idempotency-Key; do not start a new operation.",
            errorCode: "AI_USAGE_SETTLEMENT_UNKNOWN",
            operationId,
          }, { status: 503 });
        }
        // The settlement transaction committed but its response was lost.
        // release() observed the consumed row, so return the validated result
        // without creating another customer usage row.
      } catch {
        return jsonResponse({
          error: "Rexnora could not confirm whether this operation was settled. Reuse the same Idempotency-Key; do not start a new operation.",
          errorCode: "AI_USAGE_SETTLEMENT_UNKNOWN",
          operationId,
        }, { status: 503 });
      }
    }
    if (!usageError && !usage?.allowed) {
      if (usage?.duplicate === true) {
        reservationConsumed = true;
        releaseReservation = null;
        return jsonResponse({
          error: "This logical AI request has already been settled. Start a new request to create another draft.",
          errorCode: "AI_OPERATION_ALREADY_COMPLETED",
          operationId,
        }, { status: 409 });
      }
      return jsonResponse({
        error: "Monthly AI generation limit reached. No AI credit was charged for this request.",
        errorCode: "AI_CREDIT_LIMIT_REACHED",
        entitlement: usage,
      }, { status: 402 });
    }
    reservationConsumed = true;
    releaseReservation = null;
    if (!usageError && usage?.allowed && usage.duplicate !== true) {
      pendingMetricWrites.push(recordAIProviderCreditLifecycle({workspaceId:workspace.id,provider:"platform",model:"credit-reservation",task:"workflow_generation",action:"charged",credits:1}));
    }
    } else {
      // BYOK requests are billed directly by the selected provider. They do not
      // reserve, consume, or refund a Rexnora AI credit.
      reservationConsumed = true;
    }

    const { providerModelUsed, providerFallbackUsed, providerUsage, ...publicResult } = result;
    const successfulModel = latestSuccessfulModel || providerModelUsed || configuredModelForProvider(latestSuccessfulProvider);
    logOperationalEvent({
      event: "workflow_generation", requestId, operationId, route: "/api/ai/generate-workflow",
      outcome: "success", statusCode: 200,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(latestSuccessfulProvider ? { provider: latestSuccessfulProvider } : {}),
      ...(successfulModel ? { model: successfulModel } : {}),
      fallbackUsed: providerFallbackUsed === true,
      providerInputTokens: providerUsage?.inputTokens,
      providerOutputTokens: providerUsage?.outputTokens,
      providerTotalTokens: providerUsage?.totalTokens,
    });
    return jsonResponse({ ...publicResult, definition, registrySteps: executableSteps, feasibility: workflowFeasibility, missingConnections: [], connectionStatusAvailable: false, readyToTest: false }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const rawCode = error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code : undefined;
    const code = typeof rawCode === "string" && /^AI_[A-Z0-9_]{1,80}$/.test(rawCode)
      ? rawCode : error instanceof Error && /^AI_[A-Z0-9_]{1,80}$/.test(error.message)
        ? error.message : "AI_PROVIDER_ERROR";
    const responses: Record<string, { status: number; message: string }> = {
      AI_PROVIDER_CREDENTIAL_QUERY_FAILED: { status: 503, message: "Workspace provider credentials are unavailable. No Rexnora AI credit was charged. Check the encrypted integration store and retry." },
      AI_PROVIDER_SETTINGS_UNAVAILABLE: { status: 503, message: "Workspace AI provider settings are unavailable. No Rexnora AI credit was charged. Retry after the settings store is restored." },
      AI_NOT_CONFIGURED: { status: 503, message: "No configured AI provider is available for this task. Check the server-side provider keys. No Rexnora AI credit was charged." },
      AI_PROVIDER_DISABLED: { status: 503, message: "No eligible AI provider is available for this request. No Rexnora AI credit was charged." },
      AI_CONFIGURATION_ERROR: { status: 503, message: "AI provider configuration is invalid. No Rexnora AI credit was charged." },
      AI_PROMPT_REQUIRED: { status: 400, message: "Describe the workflow you want to create." },
      AI_PROMPT_TOO_LONG: { status: 400, message: `Keep the description to ${MAX_PROMPT_LENGTH} characters or fewer.` },
      AI_TIMEOUT: { status: 504, message: "The available AI providers did not respond within the request time limit. No Rexnora AI credit was charged. Please try again." },
      AI_PROVIDER_UNAVAILABLE: { status: 502, message: "The available AI providers could not be reached. No Rexnora AI credit was charged. Please try again." },
      AI_PROVIDER_OVERLOADED: { status: 503, message: "The available AI providers are temporarily overloaded after bounded retries. No Rexnora AI credit was charged. Please try again shortly." },
      AI_PROVIDER_COOLDOWN: { status: 503, message: "The available AI provider is temporarily cooling down while its health probe completes. No Rexnora AI credit was charged." },
      AI_PROVIDER_CIRCUIT_UNAVAILABLE: { status: 503, message: "Shared AI provider health storage is temporarily unavailable. No Rexnora AI credit was charged. Please retry shortly." },
      AI_PROVIDER_AUTH_ERROR: { status: 502, message: "The available AI provider credentials were rejected. This is a server configuration issue; no Rexnora AI credit was charged." },
      AI_RATE_LIMITED: { status: 429, message: "The available AI providers reached their rate limits. No Rexnora AI credit was charged. Wait a moment and try again." },
      AI_PROVIDER_ERROR: { status: 502, message: "The available AI provider could not complete this request. No Rexnora AI credit was charged." },
      AI_INVALID_RESPONSE: { status: 502, message: "The AI provider returned an unreadable response. No Rexnora AI credit was charged. Please try again." },
      AI_EMPTY_RESPONSE: { status: 502, message: "The AI provider returned no usable workflow content. No Rexnora AI credit was charged. Please try again." },
      AI_INVALID_JSON: { status: 502, message: "The AI provider returned an invalid workflow format. No Rexnora AI credit was charged. Please try again." },
      AI_INVALID_OUTPUT: { status: 422, message: "The AI provider returned an output that Rexnora could not safely validate. No Rexnora AI credit was charged." },
      AI_INVALID_REQUEST: { status: 502, message: "The AI provider request configuration is invalid. No Rexnora AI credit was charged." },
      AI_REQUEST_TOO_LARGE: { status: 413, message: "The complete serialized workflow request exceeds this model's conservative safe input budget. Rexnora will compact the planner context before trying a suitable model again. No Rexnora AI credit was charged." },
      AI_CONTEXT_TOO_LARGE: { status: 413, message: "The complete registered-node planning context exceeds Rexnora’s safe request limit. No node capabilities were removed and no Rexnora AI credit was charged. Reduce nonessential workflow detail and retry." },
      AI_SAFETY_REJECTED: { status: 422, message: "The AI provider declined this request for safety reasons. No Rexnora AI credit was charged." },
      AI_DEADLINE_EXCEEDED: { status: 504, message: "AI generation exceeded its request deadline. No Rexnora AI credit was charged. Please retry." },
      AI_ATTEMPT_LIMIT_REACHED: { status: 503, message: "The AI provider attempt budget was exhausted. No Rexnora AI credit was charged. Please retry shortly." },
      AI_UNSAFE_WORKFLOW: { status: 422, message: "The generated workflow did not pass Rexnora's safety and validation rules. No Rexnora AI credit was charged. Try describing a simpler workflow." },
    };
    const mapped = responses[code] || {
      status: code === "AI_CONTEXT_TOO_LARGE" || code === "AI_REQUEST_TOO_LARGE" ? 413
        : code === "AI_PROMPT_TOO_LONG" ? 400
          : code.includes("UNSAFE") || code.includes("INVALID_OUTPUT") ? 422 : 502,
      message: "Workflow generation failed safely (" + code + "). No Rexnora AI credit was charged. Please try again or share the request ID with support.",
    };
    if (mapped.status >= 500 || (error && typeof error === "object" && "providerStatus" in error)) {
      const reportedProviderModel = error && typeof error === "object" && "providerModel" in error &&
        typeof (error as { providerModel?: unknown }).providerModel === "string"
        ? (error as { providerModel: string }).providerModel
        : undefined;
      const failureModel = latestAttemptModel || reportedProviderModel || configuredModelForProvider(latestAttemptProvider);
      logOperationalEvent({
        event: "workflow_generation", requestId, operationId, route: "/api/ai/generate-workflow",
        outcome: "failure", statusCode: mapped.status,
        durationMs: Math.max(0, Date.now() - startedAt),
        errorCode: code,
        ...(latestAttemptProvider ? { provider: latestAttemptProvider } : {}),
        ...(failureModel ? { model: failureModel } : {}),
        providerStatus: error && typeof error === "object" && "providerStatus" in error ? Number((error as { providerStatus?: unknown }).providerStatus) : undefined,
        providerReason: error && typeof error === "object" && "providerReason" in error ? (error as { providerReason?: unknown }).providerReason : undefined,
        providerType: error && typeof error === "object" && "providerType" in error ? (error as { providerType?: unknown }).providerType : undefined,
        providerParam: error && typeof error === "object" && "providerParam" in error ? (error as { providerParam?: unknown }).providerParam : undefined,
        providerMessageCode: error && typeof error === "object" && "providerMessageCode" in error ? (error as { providerMessageCode?: unknown }).providerMessageCode : undefined,
        providerRequestId: error && typeof error === "object" && "providerRequestId" in error ? (error as { providerRequestId?: unknown }).providerRequestId : undefined,
        providerAttempt: error && typeof error === "object" && "providerAttempts" in error ? Number((error as { providerAttempts?: unknown }).providerAttempts) : undefined,
      }, console.error);
    }
    const errorRecord = error && typeof error === "object" ? error as Record<string, unknown> : {};
    const providerCandidate = typeof errorRecord.provider === "string" ? errorRecord.provider : latestAttemptProvider;
    const safeProvider: AIProviderId | undefined =
      typeof providerCandidate === "string" && ["gemini", "groq", "cloudflare"].includes(providerCandidate)
        ? providerCandidate as AIProviderId
        : undefined;
    const configuredModel = configuredModelForProvider(safeProvider);
    const modelCandidate = typeof errorRecord.providerModel === "string"
      ? errorRecord.providerModel
      : latestAttemptModel || configuredModel;
    const safeModel = typeof modelCandidate === "string" && /^[a-zA-Z0-9@._:/-]{1,100}$/.test(modelCandidate)
      ? modelCandidate : undefined;
    const rawProviderStatus = Number(errorRecord.providerStatus ?? errorRecord.status);
    const diagnostics = {
      requestId,
      errorCode: code,
      ...(safeProvider ? { provider: safeProvider } : {}),
      ...(safeModel ? { model: safeModel } : {}),
      ...(Number.isSafeInteger(rawProviderStatus) && rawProviderStatus >= 100 && rawProviderStatus <= 599
        ? { providerStatus: rawProviderStatus } : {}),
      ...(typeof errorRecord.providerReason === "string" && /^[A-Z0-9_.-]{1,80}$/i.test(errorRecord.providerReason)
        ? { providerReason: errorRecord.providerReason } : {}),
      ...(typeof errorRecord.providerType === "string" && /^[A-Z0-9_.-]{1,80}$/i.test(errorRecord.providerType)
        ? { providerType: errorRecord.providerType } : {}),
      ...(typeof errorRecord.providerParam === "string" && /^[A-Za-z0-9_.-]{1,120}$/.test(errorRecord.providerParam)
        ? { providerParam: errorRecord.providerParam } : {}),
      ...(typeof errorRecord.providerMessageCategory === "string" &&
          ["unsupported_parameter", "invalid_model", "invalid_message_format", "context_limit", "structured_output_rejected", "authentication_or_permission", "provider_rejected_request"].includes(errorRecord.providerMessageCategory)
        ? { providerMessageCategory: errorRecord.providerMessageCategory } : {}),
      ...(typeof errorRecord.providerMessageCode === "string" &&
          ["unsupported_parameter", "unsupported_response_format", "unsupported_reasoning_format", "invalid_json_schema", "generated_json_schema_mismatch", "invalid_model", "context_window_exceeded", "invalid_message_role", "unknown_provider_rejection"].includes(errorRecord.providerMessageCode)
        ? { providerMessageCode: errorRecord.providerMessageCode } : {}),
      ...(typeof errorRecord.providerRequestId === "string" && /^[A-Za-z0-9._:-]{1,100}$/.test(errorRecord.providerRequestId)
        ? { providerRequestId: errorRecord.providerRequestId } : {}),
      ...(typeof errorRecord.providerMessage === "string"
        ? { providerMessage: sanitizeProviderMessage(errorRecord.providerMessage, { prompt: diagnosticPrompt }) }
        : {}),
    };
    const response = jsonResponse({
      error: mapped.message,
      errorCode: code,
      diagnostics,
      ...(error && typeof error === "object" && "promptContextBudget" in error
        ? { promptContextBudget: (error as { promptContextBudget?: unknown }).promptContextBudget } : {}),
      ...(error && typeof error === "object" && "validationIssues" in error
        ? { validationIssues: (error as { validationIssues?: unknown }).validationIssues } : {}),
    }, { status: mapped.status });
    if (error && typeof error === "object" && "retryAfterMs" in error) {
      const retryAfterMs = Number((error as { retryAfterMs?: unknown }).retryAfterMs);
      if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
        response.headers.set("Retry-After", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      }
    }
    return response;
  } finally {
    if (releaseReservation && !reservationConsumed) {
      try {
        await releaseReservation();
      } catch {
        // Holds expire in the database if a release request cannot be delivered.
        logOperationalEvent({
          event: "workflow_generation",
          requestId,
          operationId,
          route: "/api/ai/generate-workflow",
          outcome: "failure",
          statusCode: 503,
          errorCode: "AI_USAGE_METERING_UNAVAILABLE",
          durationMs: Math.max(0, Date.now() - startedAt),
        }, console.error);
      }
    }
    await Promise.allSettled(pendingMetricWrites);
  }
}
