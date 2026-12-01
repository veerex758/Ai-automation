import type { AIProviderId, AITextRequest } from "./types";

/**
 * Context windows are provider/model facts, not inferred from a model family.
 * Unknown/custom models are measured but fail closed at gateway and adapter
 * preflight because Rexnora cannot prove that they can fit the request.
 */
const MODEL_CONTEXT_LIMITS: Record<string, number> = {
  "gemini:gemini-3.8-flash": 1_048_576,
  "gemini:gemini-3.5-flash-lite": 1_048_576,
  "gemini:gemini-3.5-flash": 1_048_576,
  "gemini:gemini-3.6-flash": 1_048_576,
  "gemini:gemini-3.7-flash": 1_048_576,
  "groq:openai/gpt-oss-120b": 131_072,
  "groq:openai/gpt-oss-20b": 131_072,
  "groq:llama-3.3-70b-versatile": 131_072,
  "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast": 24_000,
};

export const AI_CONTEXT_UTILIZATION_LIMIT = 0.82;
export const GROQ_GPT_OSS_CONTEXT_UTILIZATION_LIMIT = 0.65;
export const AI_CONTEXT_FIXED_SAFETY_TOKENS = 512;

function getModelContextUtilizationLimit(provider: AIProviderId, model: string): number {
  // Staging returned HTTP 413 for a 145KB GPT-OSS request estimated at ~102K
  // input tokens despite the nominal 131K context window. Keep this model family
  // below that observed failure point and let the planner select its compact
  // or two-stage representation before dispatch.
  if (provider === "groq" &&
      (model === "openai/gpt-oss-120b" || model === "openai/gpt-oss-20b")) {
    return GROQ_GPT_OSS_CONTEXT_UTILIZATION_LIMIT;
  }
  return AI_CONTEXT_UTILIZATION_LIMIT;
}

export type SerializedRequestBudget = {
  requestBytes: number;
  estimatedInputTokens: number;
  outputTokenBudget: number;
  contextWindowTokens?: number;
  contextUtilizationLimit?: number;
  maxSafeInputTokens?: number;
  fitsContext: boolean;
};

/**
 * A tokenizer-independent conservative estimate for JSON-heavy prompts.
 * Long identifier/key runs are split at three characters, while JSON
 * punctuation and non-whitespace symbols each count as a token. We deliberately
 * bias high; the provider's returned usage remains the authoritative count.
 */
export function estimateSerializedInputTokens(serializedRequest: string): number {
  const pieces = serializedRequest.match(/[\p{L}\p{N}_]+|[^\s]/gu) ?? [];
  let estimated = 0;
  for (const piece of pieces) {
    if (/^[\p{L}\p{N}_]+$/u.test(piece)) {
      estimated += Math.max(1, Math.ceil(Array.from(piece).length / 3));
    } else {
      estimated += 1;
    }
  }
  return Math.ceil(estimated * 1.12) + AI_CONTEXT_FIXED_SAFETY_TOKENS;
}

export function estimateInputTokenUpperBound(request: AITextRequest & {
  schema?: unknown;
  tools?: unknown;
}): number {
  const serialized = JSON.stringify({
    systemPrompt: request.systemPrompt ?? "",
    prompt: request.prompt ?? "",
    schema: request.schema,
    tools: request.tools,
  });
  return estimateSerializedInputTokens(serialized);
}

export function measureSerializedAIRequest(
  provider: AIProviderId,
  model: string,
  serializedRequestBody: string,
  outputTokenBudget: number,
): SerializedRequestBudget {
  const requestBytes = new TextEncoder().encode(serializedRequestBody).length;
  const estimatedInputTokens = estimateSerializedInputTokens(serializedRequestBody);
  const contextWindowTokens = MODEL_CONTEXT_LIMITS[provider + ":" + model];
  if (contextWindowTokens === undefined) {
    // Do not infer a context window from a provider family or model label.
    // Unknown/custom models may be measured for diagnostics, but must never
    // pass preflight or be selected as a fallback without a verified limit.
    return {
      requestBytes,
      estimatedInputTokens,
      outputTokenBudget,
      fitsContext: false,
    };
  }

  const contextUtilizationLimit = getModelContextUtilizationLimit(provider, model);
  const maxSafeInputTokens = Math.max(
    0,
    Math.floor(contextWindowTokens * contextUtilizationLimit) -
      Math.max(0, outputTokenBudget) -
      AI_CONTEXT_FIXED_SAFETY_TOKENS,
  );
  return {
    requestBytes,
    estimatedInputTokens,
    outputTokenBudget,
    contextWindowTokens,
    contextUtilizationLimit,
    maxSafeInputTokens,
    fitsContext: estimatedInputTokens <= maxSafeInputTokens,
  };
}

/** True only when a known model can hold input, output reserve and safety margin. */
export function modelCanFitRequest(
  provider: AIProviderId,
  model: string,
  estimatedInputTokens: number,
  maxOutputTokens: number,
): boolean {
  const contextWindowTokens = MODEL_CONTEXT_LIMITS[provider + ":" + model];
  if (contextWindowTokens === undefined ||
      !Number.isSafeInteger(estimatedInputTokens) ||
      !Number.isSafeInteger(maxOutputTokens) ||
      estimatedInputTokens < 0 ||
      maxOutputTokens < 0) return false;
  const contextUtilizationLimit = getModelContextUtilizationLimit(provider, model);
  const maxSafeInputTokens = Math.max(
    0,
    Math.floor(contextWindowTokens * contextUtilizationLimit) -
      maxOutputTokens -
      AI_CONTEXT_FIXED_SAFETY_TOKENS,
  );
  return estimatedInputTokens <= maxSafeInputTokens;
}
