import type { AIProviderId, AITextRequest } from "./types";

/**
 * Conservative model context ceilings used only for deciding whether a
 * different provider can safely receive an input rejected with HTTP 413.
 * Unknown/custom models fail closed and are never selected for this recovery.
 *
 * Sources:
 * - Groq GPT-OSS 120B/20B: 131,072-token context windows
 *   (https://console.groq.com/docs/model/openai/gpt-oss-120b).
 * - Cloudflare Llama 3.3 70B: 24,000-token context window
 *   (https://developers.cloudflare.com/workers-ai/models/llama-3.3-70b-instruct-fp8-fast/).
 */
const MODEL_CONTEXT_LIMITS: Record<string, number> = {
  "groq:openai/gpt-oss-120b": 131_072,
  "groq:openai/gpt-oss-20b": 131_072,
  "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast": 24_000,
};

/**
 * UTF-8 bytes are a deliberately conservative upper bound for token count:
 * unlike a heuristic chars/4 estimate, this does not undercount compact code,
 * JSON schemas, or non-English content. Add fixed room for message framing.
 */
export function estimateInputTokenUpperBound(request: AITextRequest & {
  schema?: unknown;
  tools?: unknown;
}): number {
  const parts = [
    request.systemPrompt ?? "",
    request.prompt ?? "",
    request.schema === undefined ? "" : JSON.stringify(request.schema),
    request.tools === undefined ? "" : JSON.stringify(request.tools),
  ];
  const content = parts.join("\n");
  return new TextEncoder().encode(content).length + 512;
}

/** True only when a known model has room for the full input and output budget. */
export function modelCanFitRequest(
  provider: AIProviderId,
  model: string,
  inputTokenUpperBound: number,
  maxOutputTokens: number,
): boolean {
  const limit = MODEL_CONTEXT_LIMITS[provider + ":" + model];
  if (limit === undefined) return false;
  return Number.isSafeInteger(limit) &&
    Number.isSafeInteger(inputTokenUpperBound) &&
    Number.isSafeInteger(maxOutputTokens) &&
    inputTokenUpperBound >= 0 &&
    maxOutputTokens >= 0 &&
    inputTokenUpperBound + maxOutputTokens <= limit;
}
