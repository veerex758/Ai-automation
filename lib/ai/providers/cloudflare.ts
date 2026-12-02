import { AIProviderError, classifyProviderError, normalizeProviderError } from "../errors";
import { parseStructuredJson } from "../validation/workflow-schema";
import { normalizeAIUsage, EMPTY_AI_USAGE } from "../usage";
import { measureSerializedAIRequest } from "../context-budget";
import type {
  AIProvider, AIRequestContext, AIResult, AIUsage, AITextRequest,
  AIStructuredRequest, AIToolRequest, AIToolOutput, AIToolCall,
  AIProviderAttempt,
} from "../types";

type CloudflareEnv = Record<string, string | undefined>;
type FetchLike = typeof fetch;

function requestBudgetFields(budget: ReturnType<typeof measureSerializedAIRequest>) {
  return {
    requestBytes: budget.requestBytes,
    ...(budget.maxRequestBytes !== undefined ? { maxRequestBytes: budget.maxRequestBytes } : {}),
    estimatedInputTokens: budget.estimatedInputTokens,
    ...(budget.contextWindowTokens !== undefined ? { contextWindowTokens: budget.contextWindowTokens } : {}),
    ...(budget.maxSafeInputTokens !== undefined ? { maxSafeInputTokens: budget.maxSafeInputTokens } : {}),
  };
}

function reportAttempt(context: AIRequestContext, attempt: AIProviderAttempt): void {
  try { context.onProviderAttempt?.({ ...attempt, provider: "cloudflare" }); } catch {
    // Diagnostics are best-effort and must never affect a provider request.
  }
}

export function createCloudflareProvider(options: { env?: CloudflareEnv; fetchImpl?: FetchLike } = {}): AIProvider {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  const baseUrl = (): string => {
    const accountId = (env.CLOUDFLARE_ACCOUNT_ID || "").trim();
    if (!/^[a-f0-9]{32}$/i.test(accountId)) {
      throw new AIProviderError({
        provider: "cloudflare",
        code: "AI_NOT_CONFIGURED",
        message: "Cloudflare Workers AI account configuration is invalid.",
      });
    }
    return "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/ai/v1";
  };

  async function request(
    body: Record<string, unknown>,
    context: AIRequestContext,
    requestedModel?: string,
  ): Promise<{ payload: Record<string, unknown>; model: string; requestId?: string; status: number; durationMs: number; usage: ReturnType<typeof normalizeAIUsage>; budget: ReturnType<typeof measureSerializedAIRequest> }> {
    const apiKey = env.CLOUDFLARE_API_TOKEN;
    if (!apiKey) throw new AIProviderError({ provider: "cloudflare", code: "AI_NOT_CONFIGURED", message: "Cloudflare is not configured." });
    if (context.signal?.aborted) throw new AIProviderError({ provider: "cloudflare", code: "AI_CANCELLED", message: "AI request was cancelled." });

    const model = requestedModel || env.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    if (!/^[a-zA-Z0-9@._:/-]{1,100}$/.test(model)) {
      throw new AIProviderError({ provider: "cloudflare", code: "AI_INVALID_REQUEST", message: "Cloudflare model configuration is invalid." });
    }
    const deadlineAt = context.deadlineAt ?? context.attemptBudget?.deadlineAt;
    const deadlineRemaining = deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - Date.now();
    if (deadlineRemaining <= 0) {
      throw new AIProviderError({ provider: "cloudflare", code: "AI_DEADLINE_EXCEEDED", message: "AI operation deadline was reached." });
    }

    const timeoutMs = Math.max(1, Math.min(context.timeoutMs ?? 16_000, deadlineRemaining));
    const controller = new AbortController();
    const startedAt = Date.now();
    const attempt = context.providerAttempt ?? 1;
    const fallbackUsed = context.fallbackUsed === true;
    const serializedBody = JSON.stringify({ model, ...body });
    const outputTokenBudget = typeof body.max_tokens === "number" ? body.max_tokens as number : 2200;
    const requestBudget = measureSerializedAIRequest("cloudflare", model, serializedBody, outputTokenBudget);
    const sizingFields = requestBudgetFields(requestBudget);
    let timedOut = false;
    let attemptReported = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort(context.signal?.reason);
    context.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (!requestBudget.fitsContext) {
        const error = new AIProviderError({
          provider: "cloudflare",
          code: "AI_REQUEST_TOO_LARGE",
          status: 413,
          providerModel: model,
          message: "AI request exceeds the model safe context budget.",
        });
        reportAttempt(context, {
          provider: "cloudflare", model, attempt, status: 413, stage: context.stage,
          ...sizingFields, errorCode: "AI_REQUEST_TOO_LARGE", fallbackUsed,
        });
        attemptReported = true;
        throw error;
      }
      const response = await fetchImpl(baseUrl() + "/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiKey,
          "X-Rexnora-Operation-Id": context.operationId,
        },
        signal: controller.signal,
        body: serializedBody,
        cache: "no-store",
      });
      const requestId = response.headers.get("x-request-id") || response.headers.get("cf-ray") || undefined;
      if (!response.ok) {
        let payload: unknown;
        try { payload = await response.json(); } catch { payload = undefined; }
        const error = classifyProviderError({
          provider: "cloudflare",
          status: response.status,
          headers: response.headers,
          payload,
          providerRequestId: requestId,
          providerModel: model,
        });
        reportAttempt(context, {
          provider: "cloudflare", model, attempt, status: response.status, stage: context.stage, ...sizingFields, durationMs: Math.max(0, Date.now() - startedAt), retryAfterMs: error.retryAfterMs,
          errorCode: error.code, providerReason: error.providerReason,
          providerType: error.providerType, providerParam: error.providerParam,
          providerMessageCategory: error.providerMessageCategory, providerMessageCode: error.providerMessageCode, providerRequestId: error.providerRequestId,
          fallbackUsed,
        });
        attemptReported = true;
        throw error;
      }

      let payload: unknown;
      try { payload = await response.json(); } catch (cause) {
        throw new AIProviderError({ provider: "cloudflare", code: "AI_INVALID_RESPONSE", status: response.status, providerModel: model, message: "Cloudflare returned an unreadable response.", cause });
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new AIProviderError({ provider: "cloudflare", code: "AI_INVALID_RESPONSE", status: response.status, providerModel: model, message: "Cloudflare returned an invalid response envelope." });
      }
      const record = payload as Record<string, unknown>;
      return {
        payload: record,
        model,
        requestId,
        status: response.status,
        durationMs: Math.max(0, Date.now() - startedAt),
        usage: normalizeAIUsage(record.usage),
        budget: requestBudget,
      };
    } catch (caught) {
      const error = normalizeProviderError(caught, "cloudflare", context.signal);
      if (!attemptReported && error.code !== "AI_CANCELLED") {
        reportAttempt(context, {
          provider: "cloudflare", model, attempt,
          status: error.providerStatus ?? error.status ?? (error.code === "AI_TIMEOUT" ? 504 : 502),
          stage: context.stage, ...sizingFields,
          durationMs: Math.max(0, Date.now() - startedAt),
          errorCode: error.code, retryAfterMs: error.retryAfterMs,
          providerReason: error.providerReason, providerType: error.providerType,
          providerParam: error.providerParam, providerMessageCategory: error.providerMessageCategory,
          providerMessageCode: error.providerMessageCode, providerRequestId: error.providerRequestId, fallbackUsed,
        });
      }
      if (context.signal?.aborted) {
        throw new AIProviderError({ provider: "cloudflare", code: "AI_CANCELLED", message: "AI request was cancelled.", cause: caught });
      }
      if (timedOut) {
        throw new AIProviderError({ provider: "cloudflare", code: "AI_TIMEOUT", status: 504, providerModel: model, message: "Cloudflare request timed out.", retryable: true, cause: caught });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
    }
  }

  function messages(request: AITextRequest, systemPrompt = request.systemPrompt): Array<Record<string, string>> {
    return [
      ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
      { role: "user", content: request.prompt },
    ];
  }

  function structuredRequestBody(input: AIStructuredRequest<unknown>): Record<string, unknown> {
    const schemaHint = input.schema ? "\n\nReturn JSON conforming to this schema:\n" + JSON.stringify(input.schema) : "";
    return {
      temperature: input.temperature ?? 0.2,
      max_tokens: input.maxOutputTokens ?? 2200,
      response_format: { type: "json_object" },
      messages: messages({ ...input, systemPrompt: (input.systemPrompt ?? "") + schemaHint }),
    };
  }

  function contentFrom(payload: Record<string, unknown>): { text: string; finishReason?: string; toolCalls: AIToolCall[] } {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0] && typeof choices[0] === "object" ? choices[0] as Record<string, unknown> : {};
    const message = first.message && typeof first.message === "object" ? first.message as Record<string, unknown> : {};
    const finishReason = typeof first.finish_reason === "string" ? first.finish_reason : undefined;
    const normalizedFinishReason = finishReason?.toLowerCase();
    const refusalField = typeof message.refusal === "string" && message.refusal.trim().length > 0;
    const responseText = typeof message.content === "string" ? message.content : "";
    const explicitRefusalText = /^\s*(?:i(?:'m| am) sorry[, ]*)?i (?:cannot|can't|won't|am unable to)\s+(?:help|assist|provide|comply|fulfil|fulfill)\b/i.test(responseText);
    if (["content_filter", "safety", "prohibited_content", "recitation", "blocklist", "spi", "image_safety", "blocked"].includes(normalizedFinishReason || "") || refusalField || explicitRefusalText) {
      throw new AIProviderError({ provider: "cloudflare", code: "AI_SAFETY_REJECTED", message: "Cloudflare declined the request for safety reasons." });
    }
    const text = typeof message.content === "string" ? message.content : "";
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls = rawCalls.flatMap((raw, index) => {
      if (!raw || typeof raw !== "object") return [];
      const call = raw as Record<string, unknown>;
      const fn = call.function && typeof call.function === "object" ? call.function as Record<string, unknown> : {};
      if (typeof fn.name !== "string") return [];
      let args: unknown = fn.arguments;
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch (cause) {
          throw new AIProviderError({ provider: "cloudflare", code: "AI_INVALID_OUTPUT", message: "Cloudflare returned invalid tool arguments.", cause });
        }
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new AIProviderError({ provider: "cloudflare", code: "AI_INVALID_OUTPUT", message: "Cloudflare tool arguments must be an object." });
      }
      return [{ id: typeof call.id === "string" ? call.id : "cloudflare_tool_" + index, name: fn.name, arguments: args as Record<string, unknown> }];
    });
    if (!text.trim() && !toolCalls.length) {
      throw new AIProviderError({ provider: "cloudflare", code: "AI_EMPTY_RESPONSE", message: "Cloudflare returned no content." });
    }
    return { text, finishReason, toolCalls };
  }

  function reportOutput(context: AIRequestContext, result: { model: string; requestId?: string; status: number; durationMs: number; usage: AIUsage; budget: ReturnType<typeof measureSerializedAIRequest> }, error?: unknown): void {
    const code = error instanceof AIProviderError ? error.code : undefined;
    reportAttempt(context, {
      provider: "cloudflare", model: result.model, attempt: context.providerAttempt ?? 1,
      status: result.status,
      stage: context.stage,
      ...requestBudgetFields(result.budget), durationMs: result.durationMs, providerRequestId: result.requestId,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      totalTokens: result.usage.totalTokens,
      ...(result.usage.providerCostUsd !== undefined ? { providerCostUsd: result.usage.providerCostUsd } : {}),
      ...(code ? { errorCode: code } : {}),
      ...(error instanceof AIProviderError && error.validationIssues?.length ? { validationIssues: error.validationIssues } : {}),
      fallbackUsed: context.fallbackUsed === true,
    });
  }

  const provider: AIProvider = {
    id: "cloudflare",
    capabilities: { text: true, structuredOutput: true, toolCalling: true },
    isConfigured: () => Boolean(env.CLOUDFLARE_API_TOKEN && /^[a-f0-9]{32}$/i.test((env.CLOUDFLARE_ACCOUNT_ID || "").trim())),

    async generateText(input: AITextRequest, context: AIRequestContext): Promise<AIResult<string>> {
      const result = await request({
        temperature: input.temperature ?? 0.2,
        max_tokens: input.maxOutputTokens ?? 1600,
        messages: messages(input),
      }, context, input.model);
      try {
        const content = contentFrom(result.payload);
        reportOutput(context, result);
        return { output: content.text, provider: "cloudflare", model: result.model, requestId: result.requestId, durationMs: result.durationMs, usage: result.usage ?? EMPTY_AI_USAGE, fallbackUsed: context.fallbackUsed === true };
      } catch (error) {
        reportOutput(context, result, error);
        throw error;
      }
    },

    serializeStructuredRequest(input: AIStructuredRequest<unknown>, model: string) {
      return JSON.stringify({ model, ...structuredRequestBody({ ...input, model }) });
    },

    async generateStructured<T = unknown>(input: AIStructuredRequest<T>, context: AIRequestContext): Promise<AIResult<T>> {
      const model = input.model || env.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
      const result = await request(
        structuredRequestBody({ ...input, model }),
        context,
        model,
      );
      try {
        const content = contentFrom(result.payload);
        const output = parseStructuredJson<T>(content.text, "cloudflare", input.validate);
        reportOutput(context, result);
        return { output, provider: "cloudflare", model: result.model, requestId: result.requestId, durationMs: result.durationMs, usage: result.usage ?? EMPTY_AI_USAGE, fallbackUsed: context.fallbackUsed === true };
      } catch (error) {
        reportOutput(context, result, error);
        throw error;
      }
    },

    async generateWithTools(input: AIToolRequest, context: AIRequestContext): Promise<AIResult<AIToolOutput>> {
      if (!input.tools.length) throw new AIProviderError({ provider: "cloudflare", code: "AI_INVALID_REQUEST", message: "At least one tool definition is required." });
      const result = await request({
        temperature: input.temperature ?? 0.2,
        max_tokens: input.maxOutputTokens ?? 1800,
        messages: messages(input),
        tools: input.tools.map((tool) => ({
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        })),
        tool_choice: input.toolChoice ?? "auto",
      }, context, input.model);
      try {
        const content = contentFrom(result.payload);
        reportOutput(context, result);
        return { output: { text: content.text, toolCalls: content.toolCalls, finishReason: content.finishReason }, provider: "cloudflare", model: result.model, requestId: result.requestId, durationMs: result.durationMs, usage: result.usage ?? EMPTY_AI_USAGE, fallbackUsed: context.fallbackUsed === true };
      } catch (error) {
        reportOutput(context, result, error);
        throw error;
      }
    },
  };

  return provider;
}
