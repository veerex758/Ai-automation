import { AIProviderError, classifyProviderError, normalizeProviderError } from "../errors";
import { parseStructuredJson } from "../validation/workflow-schema";
import { normalizeAIUsage, EMPTY_AI_USAGE } from "../usage";
import { measureSerializedAIRequest } from "../context-budget";
import type {
  AIProvider, AIRequestContext, AIResult, AIUsage, AITextRequest,
  AIStructuredRequest, AIToolRequest, AIToolOutput, AIToolCall,
  AIProviderAttempt,
} from "../types";

type GroqEnv = Record<string, string | undefined>;
type FetchLike = typeof fetch;

function requestBudgetFields(budget: ReturnType<typeof measureSerializedAIRequest>) {
  return {
    requestBytes: budget.requestBytes,
    ...(budget.maxRequestBytes !== undefined ? { maxRequestBytes: budget.maxRequestBytes } : {}),
    estimatedInputTokens: budget.estimatedInputTokens,
    ...(budget.contextWindowTokens !== undefined ? { contextWindowTokens: budget.contextWindowTokens } : {}),
    ...(budget.maxSafeInputTokens !== undefined ? { maxSafeInputTokens: budget.maxSafeInputTokens } : {}),
    ...(budget.contextUtilizationLimit !== undefined ? { contextUtilizationLimit: budget.contextUtilizationLimit } : {}),
  };
}

function reportAttempt(context: AIRequestContext, attempt: AIProviderAttempt): void {
  try { context.onProviderAttempt?.({ ...attempt, provider: "groq" }); } catch {
    // Diagnostics are best-effort and must never affect a provider request.
  }
}

function providerPromptFromBody(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.filter((entry) =>
    Boolean(entry) && typeof entry === "object" && (entry as Record<string, unknown>).role === "user"
  ).map((entry) => {
    const content = (entry as Record<string, unknown>).content;
    if (typeof content === "string") return content;
    return content === undefined ? "" : JSON.stringify(content);
  }).filter(Boolean).join("\n").slice(0, 20_000);
}

export function createGroqProvider(options: { env?: GroqEnv; fetchImpl?: FetchLike } = {}): AIProvider {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  const baseUrl = (): string => {
    const raw = (env.GROQ_API_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
    let parsed: URL;
    try { parsed = new URL(raw); } catch {
      throw new AIProviderError({ provider: "groq", code: "AI_INVALID_REQUEST", message: "Groq endpoint configuration is invalid." });
    }
    if (parsed.protocol !== "https:" && !(env.NODE_ENV !== "production" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
      throw new AIProviderError({ provider: "groq", code: "AI_INVALID_REQUEST", message: "Groq endpoint must use HTTPS." });
    }
    return raw;
  };

  async function request(
    body: Record<string, unknown>,
    context: AIRequestContext,
    requestedModel?: string,
  ): Promise<{ payload: Record<string, unknown>; model: string; requestId?: string; status: number; durationMs: number; usage: ReturnType<typeof normalizeAIUsage>; budget: ReturnType<typeof measureSerializedAIRequest> }> {
    const apiKey = env.GROQ_API_KEY;
    if (!apiKey) throw new AIProviderError({ provider: "groq", code: "AI_NOT_CONFIGURED", message: "Groq is not configured." });
    if (context.signal?.aborted) throw new AIProviderError({ provider: "groq", code: "AI_CANCELLED", message: "AI request was cancelled." });

    const model = requestedModel || env.GROQ_AI_MODEL || "openai/gpt-oss-120b";
    if (!/^[a-zA-Z0-9._:/-]{1,100}$/.test(model)) {
      throw new AIProviderError({ provider: "groq", code: "AI_INVALID_REQUEST", message: "Groq model configuration is invalid." });
    }
    const deadlineAt = context.deadlineAt ?? context.attemptBudget?.deadlineAt;
    const deadlineRemaining = deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - Date.now();
    if (deadlineRemaining <= 0) {
      throw new AIProviderError({ provider: "groq", code: "AI_DEADLINE_EXCEEDED", message: "AI operation deadline was reached." });
    }

    const timeoutMs = Math.max(1, Math.min(context.timeoutMs ?? 16_000, deadlineRemaining));
    const controller = new AbortController();
    const startedAt = Date.now();
    const attempt = context.providerAttempt ?? 1;
    const fallbackUsed = context.fallbackUsed === true;
    const serializedBody = JSON.stringify({ model, ...body });
    const outputTokenBudget = typeof body.max_completion_tokens === "number" ? body.max_completion_tokens as number : 2200;
    const requestBudget = measureSerializedAIRequest(
      "groq",
      model,
      serializedBody,
      outputTokenBudget,
    );
    const sizingFields = requestBudgetFields(requestBudget);
    let timedOut = false;
    let attemptReported = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort(context.signal?.reason);
    context.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (!requestBudget.fitsContext) {
        const error = new AIProviderError({
          provider: "groq",
          code: "AI_REQUEST_TOO_LARGE",
          status: 413,
          providerModel: model,
          message: "AI request exceeds the model's conservative safe input budget.",
        });
        reportAttempt(context, {
          provider: "groq", model, attempt, status: 413, stage: context.stage,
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
      const requestId = response.headers.get("x-request-id") || response.headers.get("x-groq-request-id") || undefined;
      if (!response.ok) {
        let payload: unknown;
        let rawMessage: string | undefined;
        try {
          if (typeof response.text === "function") {
            const rawBody = await response.text();
            if (rawBody) {
              try { payload = JSON.parse(rawBody); }
              catch { rawMessage = rawBody; }
            }
          } else {
            try { payload = await response.json(); } catch { payload = undefined; }
          }
        } catch { payload = undefined; }
        const error = classifyProviderError({
          provider: "groq",
          status: response.status,
          headers: response.headers,
          payload,
          providerRequestId: requestId,
          providerModel: model,
          prompt: providerPromptFromBody(body),
          apiKey,
          rawMessage,
        });
        reportAttempt(context, {
          provider: "groq", model, attempt, status: response.status, stage: context.stage, ...sizingFields, durationMs: Math.max(0, Date.now() - startedAt), retryAfterMs: error.retryAfterMs,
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
        throw new AIProviderError({ provider: "groq", code: "AI_INVALID_RESPONSE", status: response.status, providerModel: model, message: "Groq returned an unreadable response.", cause });
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new AIProviderError({ provider: "groq", code: "AI_INVALID_RESPONSE", status: response.status, providerModel: model, message: "Groq returned an invalid response envelope." });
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
      const error = normalizeProviderError(caught, "groq", context.signal);
      if (!attemptReported && error.code !== "AI_CANCELLED") {
        reportAttempt(context, {
          provider: "groq", model, attempt,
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
        throw new AIProviderError({ provider: "groq", code: "AI_CANCELLED", message: "AI request was cancelled.", cause: caught });
      }
      if (timedOut) {
        throw new AIProviderError({ provider: "groq", code: "AI_TIMEOUT", status: 504, providerModel: model, message: "Groq request timed out.", retryable: true, cause: caught });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", onAbort);
    }
  }

  function messages(
    request: AITextRequest,
    systemPrompt = request.systemPrompt,
    mergeSystemIntoUser = false,
  ): Array<Record<string, string>> {
    if (mergeSystemIntoUser) {
      return [{
        role: "user",
        content: [systemPrompt, request.prompt].filter((part) => Boolean(part?.trim())).join("\n\n"),
      }];
    }
    return [
      ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
      { role: "user", content: request.prompt },
    ];
  }

  function structuredRequestBody(input: AIStructuredRequest<unknown>, model: string): Record<string, unknown> {
    const schemaHint = input.schema ? "\n\nReturn JSON conforming to this schema:\n" + JSON.stringify(input.schema) : "";
    const isGPTOSS = /^(?:openai\/)?gpt-oss-(?:20b|120b)$/i.test(model);
    const structuredInstructions = [
      (input.systemPrompt ?? "") + schemaHint,
      "Return exactly one valid JSON object. Do not include markdown fences, reasoning text, or commentary outside the JSON object.",
    ].filter(Boolean).join("\n\n");
    return {
      temperature: input.temperature ?? (isGPTOSS ? 0.6 : 0.2),
      max_completion_tokens: input.maxOutputTokens ?? (isGPTOSS ? 4096 : 2200),
      response_format: { type: "json_object" },
      ...(isGPTOSS ? { include_reasoning: false, reasoning_effort: "medium" } : {}),
      messages: messages({ ...input, systemPrompt: structuredInstructions }, structuredInstructions, isGPTOSS),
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
      throw new AIProviderError({ provider: "groq", code: "AI_SAFETY_REJECTED", message: "Groq declined the request for safety reasons." });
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
          throw new AIProviderError({ provider: "groq", code: "AI_INVALID_OUTPUT", message: "Groq returned invalid tool arguments.", cause });
        }
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new AIProviderError({ provider: "groq", code: "AI_INVALID_OUTPUT", message: "Groq tool arguments must be an object." });
      }
      return [{ id: typeof call.id === "string" ? call.id : "groq_tool_" + index, name: fn.name, arguments: args as Record<string, unknown> }];
    });
    if (!text.trim() && !toolCalls.length) {
      throw new AIProviderError({ provider: "groq", code: "AI_EMPTY_RESPONSE", message: "Groq returned no content." });
    }
    return { text, finishReason, toolCalls };
  }

  function reportOutput(context: AIRequestContext, result: { model: string; requestId?: string; status: number; durationMs: number; usage: AIUsage; budget: ReturnType<typeof measureSerializedAIRequest> }, error?: unknown): void {
    const code = error instanceof AIProviderError ? error.code : undefined;
    reportAttempt(context, {
      provider: "groq", model: result.model, attempt: context.providerAttempt ?? 1,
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
    id: "groq",
    capabilities: { text: true, structuredOutput: true, toolCalling: true },
    isConfigured: () => Boolean(env.GROQ_API_KEY),

    async generateText(input: AITextRequest, context: AIRequestContext): Promise<AIResult<string>> {
      const result = await request({
        temperature: input.temperature ?? 0.2,
        max_completion_tokens: input.maxOutputTokens ?? 1600,
        messages: messages(input),
      }, context, input.model);
      try {
        const content = contentFrom(result.payload);
        reportOutput(context, result);
        return { output: content.text, provider: "groq", model: result.model, requestId: result.requestId, durationMs: result.durationMs, usage: result.usage ?? EMPTY_AI_USAGE, fallbackUsed: context.fallbackUsed === true };
      } catch (error) {
        reportOutput(context, result, error);
        throw error;
      }
    },

    serializeStructuredRequest(input: AIStructuredRequest<unknown>, model: string) {
      return JSON.stringify({ model, ...structuredRequestBody({ ...input, model }, model) });
    },

    async generateStructured<T = unknown>(input: AIStructuredRequest<T>, context: AIRequestContext): Promise<AIResult<T>> {
      const model = input.model || env.GROQ_AI_MODEL || "openai/gpt-oss-120b";
      const result = await request(
        structuredRequestBody({ ...input, model }, model),
        context,
        model,
      );
      try {
        const content = contentFrom(result.payload);
        const output = parseStructuredJson<T>(content.text, "groq", input.validate);
        reportOutput(context, result);
        return { output, provider: "groq", model: result.model, requestId: result.requestId, durationMs: result.durationMs, usage: result.usage ?? EMPTY_AI_USAGE, fallbackUsed: context.fallbackUsed === true };
      } catch (error) {
        reportOutput(context, result, error);
        throw error;
      }
    },

    async generateWithTools(input: AIToolRequest, context: AIRequestContext): Promise<AIResult<AIToolOutput>> {
      if (!input.tools.length) throw new AIProviderError({ provider: "groq", code: "AI_INVALID_REQUEST", message: "At least one tool definition is required." });
      const result = await request({
        temperature: input.temperature ?? 0.2,
        max_completion_tokens: input.maxOutputTokens ?? 1800,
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
        return { output: { text: content.text, toolCalls: content.toolCalls, finishReason: content.finishReason }, provider: "groq", model: result.model, requestId: result.requestId, durationMs: result.durationMs, usage: result.usage ?? EMPTY_AI_USAGE, fallbackUsed: context.fallbackUsed === true };
      } catch (error) {
        reportOutput(context, result, error);
        throw error;
      }
    },
  };

  return provider;
}
