import type { AIErrorCode, AIProviderId } from "./types";

export type AIValidationIssue = { path: string; code: string };

export class AIProviderError extends Error {
  readonly code: AIErrorCode;
  readonly provider: AIProviderId;
  readonly status?: number;
  /** Compatibility fields used by the existing workflow diagnostics route. */
  readonly providerStatus?: number;
  readonly providerModel?: string;
  readonly retryAfterMs?: number;
  readonly providerRequestId?: string;
  readonly providerReason?: string;
  readonly providerType?: string;
  readonly providerMessage?: string;
  readonly providerParam?: string;
  readonly providerMessageCategory?: "unsupported_parameter" | "invalid_model" | "invalid_message_format" | "context_limit" | "structured_output_rejected" | "authentication_or_permission" | "provider_rejected_request";
  readonly providerMessageCode?: "unsupported_parameter" | "unsupported_response_format" | "unsupported_reasoning_format" | "invalid_json_schema" | "generated_json_schema_mismatch" | "invalid_model" | "context_window_exceeded" | "invalid_message_role" | "unknown_provider_rejection";
  readonly validationIssues?: AIValidationIssue[];
  providerAttempts?: number;
  readonly retryable: boolean;
  readonly safeMessage?: string;

  constructor(args: {
    code: AIErrorCode;
    provider: AIProviderId;
    message?: string;
    status?: number;
    providerStatus?: number;
    providerModel?: string;
    retryAfterMs?: number;
    providerRequestId?: string;
    providerReason?: string;
    providerType?: string;
    providerMessage?: string;
    providerParam?: string;
    providerMessageCategory?: AIProviderError["providerMessageCategory"];
    providerMessageCode?: AIProviderError["providerMessageCode"];
    validationIssues?: AIValidationIssue[];
    providerAttempts?: number;
    retryable?: boolean;
    cause?: unknown;
  }) {
    // Keep Error.message equal to the stable code: existing API routes map it to
    // safe customer-facing copy and must never surface provider response text.
    super(args.code, args.cause === undefined ? undefined : { cause: args.cause });
    this.name = "AIProviderError";
    this.code = args.code;
    this.provider = args.provider;
    this.status = args.status ?? args.providerStatus;
    this.providerStatus = args.providerStatus ?? args.status;
    this.providerModel = args.providerModel;
    this.retryAfterMs = args.retryAfterMs;
    this.providerRequestId = safeCode(args.providerRequestId, /^[A-Za-z0-9._:-]{1,100}$/);
    this.providerReason = safeCode(args.providerReason, /^[A-Z0-9_.-]{1,80}$/i);
    this.providerType = safeCode(args.providerType, /^[A-Z0-9_.-]{1,80}$/i);
    this.providerMessage = typeof args.providerMessage === "string" ? args.providerMessage.slice(0, 500) : undefined;
    this.providerParam = safeCode(args.providerParam, /^[A-Za-z0-9_.\[\]-]{1,120}$/);
    this.providerMessageCategory = args.providerMessageCategory;
    this.providerMessageCode = args.providerMessageCode;
    this.validationIssues = Array.isArray(args.validationIssues)
      ? args.validationIssues.slice(0, 8).flatMap((issue) => {
          if (!issue || typeof issue.path !== "string" || typeof issue.code !== "string") return [];
          const path = issue.path.split(".").map((part) => part.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40)).join(".").slice(0, 120);
          const code = issue.code.replace(/[^a-z0-9_]/gi, "").slice(0, 60);
          return code ? [{ path, code }] : [];
        })
      : undefined;
    this.providerAttempts = args.providerAttempts;
    this.retryable = args.retryable ?? false;
    this.safeMessage = args.message;
  }
}

function safeCode(value: string | null | undefined, pattern: RegExp): string | undefined {
  return value && pattern.test(value) ? value : undefined;
}

export function sanitizeProviderMessage(
  value: unknown,
  options: { prompt?: string; apiKey?: string } = {},
): string | undefined {
  if (typeof value !== "string") return undefined;
  let message = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!message) return undefined;
  if (options.apiKey) message = message.split(options.apiKey).join("[REDACTED]");

  const tokens = (input: string) => input.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const promptTokens = new Set(tokens(options.prompt ?? ""));
  if (tokens(message).some((token) => promptTokens.has(token))) {
    return "Provider message withheld because it may contain request content.";
  }

  message = message
    .replace(/\bauthorization\s*[:=]\s*(?:(?:Bearer|Basic|Token)\s+)?[^\s,;]+/gi, "Authorization=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[REDACTED]@")
    .replace(/\b(?:AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[REDACTED]")
    .replace(/\b(api[_ -]?key|access[_ -]?token|token|secret|password)\b\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&#\s]+/gi, "$1[REDACTED]");
  return message.slice(0, 500).trim() || undefined;
}

function retryAfterMs(headers?: Headers, payload?: unknown): number | undefined {
  const headerValue = headers?.get("retry-after");
  let headerDelay = 0;
  if (headerValue) {
    const seconds = Number(headerValue);
    headerDelay = Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000
      : Math.max(0, Date.parse(headerValue) - Date.now());
  }
  const error = payload && typeof payload === "object"
    ? (payload as Record<string, unknown>).error : undefined;
  const details = error && typeof error === "object" && Array.isArray((error as Record<string, unknown>).details)
    ? (error as Record<string, unknown>).details as Array<Record<string, unknown>> : [];
  const retryInfo = details.find((item) =>
    typeof item?.["@type"] === "string" && String(item["@type"]).includes("RetryInfo")
  );
  const retryDelay = retryInfo?.retryDelay;
  const bodyMatch = typeof retryDelay === "string" ? retryDelay.match(/^(\d+(?:\.\d+)?)s$/i) : null;
  const bodyDelay = bodyMatch ? Math.ceil(Number(bodyMatch[1]) * 1000) : 0;
  const value = Math.max(headerDelay, bodyDelay);
  return value > 0 ? Math.min(10 * 60 * 1000, Math.ceil(value)) : undefined;
}

export function classifyProviderError(args: {
  provider: AIProviderId;
  status?: number;
  headers?: Headers;
  payload?: unknown;
  providerRequestId?: string | null;
  providerModel?: string;
  prompt?: string;
  apiKey?: string;
  rawMessage?: string;
  cause?: unknown;
}): AIProviderError {
  const status = args.status;
  let code: AIErrorCode = "AI_PROVIDER_ERROR";
  let retryable = false;

  if (status === 413) code = "AI_REQUEST_TOO_LARGE";
  else if (status === 400 || status === 404 || status === 422) code = "AI_INVALID_REQUEST";
  else if (status === 401 || status === 403) code = "AI_PROVIDER_AUTH_ERROR";
  else if (status === 408) { code = "AI_TIMEOUT"; retryable = true; }
  else if (status === 429) { code = "AI_RATE_LIMITED"; retryable = true; }
  else if (status === 503) { code = "AI_PROVIDER_OVERLOADED"; retryable = true; }
  else if ([500, 502, 504].includes(Number(status))) { code = "AI_PROVIDER_ERROR"; retryable = true; }

  const errorBody = args.payload && typeof args.payload === "object"
    ? (args.payload as Record<string, unknown>).error : undefined;
  const details = errorBody && typeof errorBody === "object"
    ? errorBody as Record<string, unknown> : {};
  const payloadRecord = args.payload && typeof args.payload === "object"
    ? args.payload as Record<string, unknown> : {};
  const messageCandidate = typeof details.message === "string" ? details.message
    : typeof errorBody === "string" ? errorBody
      : typeof payloadRecord.message === "string" ? payloadRecord.message : args.rawMessage;
  const providerMessage = sanitizeProviderMessage(messageCandidate, {
    prompt: args.prompt,
    apiKey: args.apiKey,
  });
  const reason = [details.status, details.reason, details.code]
    .find((item) => typeof item === "string" && /^[A-Z0-9_.-]{1,80}$/i.test(item as string));
  const type = typeof details.type === "string" && /^[A-Z0-9_.-]{1,80}$/i.test(details.type)
    ? details.type : undefined;

  const rawMessage = typeof details.message === "string" ? details.message.toLowerCase() : "";
  const paramFromMessage = rawMessage.match(/(?:unsupported|unknown|invalid|unrecognized)\s+(?:parameter|field)\s*[:=]?\s*["'`]?([a-z][a-z0-9_.-]{0,79})/i)?.[1];
  const param = typeof details.param === "string" && /^[A-Za-z0-9_.-]{1,120}$/.test(details.param)
    ? details.param
    : paramFromMessage && /^[A-Za-z0-9_.-]{1,120}$/.test(paramFromMessage) ? paramFromMessage : undefined;
  const providerMessageCode: AIProviderError["providerMessageCode"] =
    /reasoning_format/.test(rawMessage) && /(unsupported|not supported|does not support|invalid|must|required)/.test(rawMessage)
      ? "unsupported_reasoning_format"
      : /response_format/.test(rawMessage) && /(unsupported|not supported|does not support|invalid)/.test(rawMessage)
        ? "unsupported_response_format"
        : /generated json/.test(rawMessage) && /(schema|match|expected)/.test(rawMessage)
          ? "generated_json_schema_mismatch"
          : /json.?schema/.test(rawMessage) && /(invalid|unsupported|not supported|must|require)/.test(rawMessage)
            ? "invalid_json_schema"
            : /context/.test(rawMessage) && /(window|length|limit|too large|exceed)/.test(rawMessage)
              ? "context_window_exceeded"
              : /role/.test(rawMessage) && /(invalid|unsupported|not allowed)/.test(rawMessage)
                ? "invalid_message_role"
                : param ? "unsupported_parameter"
                  : /model/.test(rawMessage) && /(not found|unknown|invalid|unsupported)/.test(rawMessage)
                    ? "invalid_model"
                    : status === 400 || status === 404 || status === 422
                      ? "unknown_provider_rejection" : undefined;
  const providerMessageCategory: AIProviderError["providerMessageCategory"] =
    providerMessageCode === "unsupported_parameter" || providerMessageCode === "unsupported_response_format" ||
    providerMessageCode === "unsupported_reasoning_format"
      ? "unsupported_parameter"
      : providerMessageCode === "invalid_model" ? "invalid_model"
        : providerMessageCode === "invalid_message_role" ? "invalid_message_format"
          : providerMessageCode === "context_window_exceeded" ? "context_limit"
            : providerMessageCode === "invalid_json_schema" || providerMessageCode === "generated_json_schema_mismatch"
              ? "structured_output_rejected"
              : status === 401 || status === 403 ? "authentication_or_permission"
                : status === 400 || status === 404 || status === 422 ? "provider_rejected_request" : undefined;
  return new AIProviderError({
    provider: args.provider,
    code,
    status,
    providerModel: args.providerModel,
    retryAfterMs: retryAfterMs(args.headers, args.payload),
    providerRequestId: args.providerRequestId ?? args.headers?.get("x-request-id") ?? args.headers?.get("x-goog-request-id") ?? undefined,
    providerReason: typeof reason === "string" ? reason : undefined,
    providerType: type,
    providerMessage,
    providerParam: param,
    providerMessageCategory,
    providerMessageCode,
    retryable,
    cause: args.cause,
  });
}

export function normalizeProviderError(error: unknown, provider: AIProviderId, signal?: AbortSignal): AIProviderError {
  if (error instanceof AIProviderError) return error;
  if (signal?.aborted) {
    return new AIProviderError({ provider, code: "AI_CANCELLED", message: "AI request was cancelled.", cause: error });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new AIProviderError({ provider, code: "AI_TIMEOUT", status: 504, message: "AI provider request timed out.", retryable: true, cause: error });
  }
  if (error instanceof TypeError || (error instanceof Error && /fetch failed|network|socket|econn|enotfound/i.test(error.message))) {
    return new AIProviderError({ provider, code: "AI_PROVIDER_UNAVAILABLE", status: 502, message: "AI provider could not be reached.", retryable: true, cause: error });
  }
  return new AIProviderError({ provider, code: "AI_PROVIDER_ERROR", message: "AI provider request failed.", cause: error });
}
