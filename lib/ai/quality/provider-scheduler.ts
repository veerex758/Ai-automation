import type { AIProviderId } from "../types";

export type QualificationProviderFailure = {
  status?: number;
  errorCode?: string;
  retryAfterMs?: number;
};

export type QualificationProviderUsage = {
  observedAt: string;
  inputTokens: number;
  outputTokens: number;
  requests: number;
  estimatedInputTokens?: number;
  status?: number;
  errorCode?: string;
  retryAfterMs?: number;
};

export type QualificationSchedule = {
  minimumIntervalMs: number;
  softTokensPerMinute: number;
  softRequestsPerMinute: number;
  observedTokensLastMinute: number;
  observedRequestsLastMinute: number;
  projectedTokensNextRequest: number;
  requestExceedsSoftTokenLimit: boolean;
  quotaWaitMs: number;
  retryAfterMs: number;
  rateLimitStreak: number;
  delayMs: number;
};

const PROVIDER_DEFAULTS: Record<AIProviderId, {
  intervalMs: number;
  backoffMs: number;
  softTokensPerMinute: number;
  softRequestsPerMinute: number;
}> = {
  // Rexnora-side soft caps, not a claim about an individual account's entitlement.
  // Groq's published Developer-plan base for GPT-OSS 120B is 8K TPM / 30 RPM;
  // leave headroom and let each workspace override this from its Limits page.
  // Cloudflare publishes text-generation RPM limits (300 default, lower for
  // certain paid models), but no general TPM cap for this model. Its token cap
  // below is an independent Rexnora workload guard, not a Cloudflare quota.
  groq: { intervalMs: 2_500, backoffMs: 30_000, softTokensPerMinute: 7_500, softRequestsPerMinute: 20 },
  cloudflare: { intervalMs: 1_000, backoffMs: 15_000, softTokensPerMinute: 300_000, softRequestsPerMinute: 60 },
  gemini: { intervalMs: 500, backoffMs: 5_000, softTokensPerMinute: 120_000, softRequestsPerMinute: 10 },
};

function boundedEnvInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(env[name]);
  return Number.isSafeInteger(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
}

/**
 * Provider rate scheduling is independent from model context preflight.
 * Context limits answer "can this request fit?". This helper estimates recent
 * rolling-minute provider usage, limits qualification RPM/TPM to configurable
 * Rexnora soft caps, and honors Retry-After after a real 429.
 */
export function getQualificationSchedule(
  provider: AIProviderId,
  failures: QualificationProviderFailure[],
  usage: QualificationProviderUsage[] = [],
  env: Record<string, string | undefined> = process.env,
  nowMs = Date.now(),
): QualificationSchedule {
  const defaults = PROVIDER_DEFAULTS[provider];
  const prefix = "AI_QUALIFICATION_" + provider.toUpperCase();
  const minimumIntervalMs = boundedEnvInteger(env, prefix + "_MIN_INTERVAL_MS", defaults.intervalMs, 0, 30_000);
  const fallbackBackoffMs = boundedEnvInteger(env, prefix + "_429_BACKOFF_MS", defaults.backoffMs, 1_000, 120_000);
  const softTokensPerMinute = boundedEnvInteger(
    env, prefix + "_SOFT_TOKENS_PER_MINUTE", defaults.softTokensPerMinute, 1_000, 5_000_000,
  );
  const softRequestsPerMinute = boundedEnvInteger(
    env, prefix + "_SOFT_REQUESTS_PER_MINUTE", defaults.softRequestsPerMinute, 1, 600,
  );

  // Prefer chronological provider-attempt events. A later successful call
  // clears an earlier 429 streak; otherwise use persisted failure diagnostics
  // for legacy run rows created before attempt events were stored.
  const orderedAttemptEvents = usage
    .filter((entry) => Number.isFinite(Date.parse(entry.observedAt)) &&
      (entry.status !== undefined || entry.errorCode !== undefined))
    .slice()
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  let rateLimitStreak = 0;
  let latestRateLimit: QualificationProviderUsage | QualificationProviderFailure | undefined;
  if (orderedAttemptEvents.length) {
    for (const event of orderedAttemptEvents.slice(-5).reverse()) {
      if (event.status !== 429 && event.errorCode !== "AI_RATE_LIMITED") break;
      rateLimitStreak += 1;
      if (!latestRateLimit) latestRateLimit = event;
    }
  } else {
    for (const failure of failures.slice(-5).reverse()) {
      if (failure.status !== 429 && failure.errorCode !== "AI_RATE_LIMITED") break;
      rateLimitStreak += 1;
      if (!latestRateLimit) latestRateLimit = failure;
    }
  }
  const retryAfterMs = latestRateLimit && Number.isSafeInteger(latestRateLimit.retryAfterMs)
    ? Math.max(0, Math.min(600_000, latestRateLimit.retryAfterMs!))
    : 0;
  const exponentialBackoffMs = rateLimitStreak
    ? Math.min(120_000, fallbackBackoffMs * (2 ** Math.max(0, rateLimitStreak - 1)))
    : 0;
  const rateLimitWaitMs = rateLimitStreak
    ? Math.max(retryAfterMs, exponentialBackoffMs)
    : 0;

  const validUsage = usage.flatMap((entry) => {
    const observedAt = Date.parse(entry.observedAt);
    if (!Number.isFinite(observedAt) || observedAt > nowMs) return [];
    const inputTokens = Number.isSafeInteger(entry.inputTokens) ? Math.max(0, entry.inputTokens) : 0;
    const outputTokens = Number.isSafeInteger(entry.outputTokens) ? Math.max(0, entry.outputTokens) : 0;
    const requests = Number.isSafeInteger(entry.requests) ? Math.max(0, entry.requests) : 0;
    const actualTokens = inputTokens + outputTokens;
    const forecastTokens = actualTokens > 0
      ? actualTokens
      : Number.isSafeInteger(entry.estimatedInputTokens)
        ? Math.max(0, entry.estimatedInputTokens ?? 0)
        : 0;
    return [{ observedAt, tokens: actualTokens, forecastTokens, requests }];
  }).sort((a, b) => a.observedAt - b.observedAt);
  const recentUsage = validUsage.filter((entry) => nowMs - entry.observedAt < 60_000);

  const observedTokensLastMinute = recentUsage.reduce((sum, entry) => sum + entry.tokens, 0);
  const observedRequestsLastMinute = recentUsage.reduce((sum, entry) => sum + entry.requests, 0);

  // Forecast the next request using the latest five attempts even after those
  // events age out of the rolling window. Waiting clears prior TPM/RPM use; it
  // cannot make a single request larger than the configured soft TPM fit.
  const forecastUsage = validUsage.slice(-5);
  const forecastTokens = forecastUsage.reduce((sum, entry) => sum + entry.forecastTokens, 0);
  const forecastRequests = forecastUsage.reduce((sum, entry) => sum + entry.requests, 0);
  const projectedTokensNextRequest = forecastRequests > 0
    ? Math.ceil(forecastTokens / forecastRequests)
    : 0;
  const requestExceedsSoftTokenLimit = projectedTokensNextRequest > softTokensPerMinute;

  let projectedTokens = observedTokensLastMinute + projectedTokensNextRequest;
  let projectedRequests = observedRequestsLastMinute + 1;
  let quotaWaitMs = 0;
  if (!requestExceedsSoftTokenLimit) {
    for (const entry of recentUsage) {
      if (projectedTokens <= softTokensPerMinute && projectedRequests <= softRequestsPerMinute) break;
      projectedTokens = Math.max(0, projectedTokens - entry.tokens);
      projectedRequests = Math.max(0, projectedRequests - entry.requests);
      quotaWaitMs = Math.max(quotaWaitMs, Math.max(0, entry.observedAt + 60_000 - nowMs));
    }
  }

  return {
    minimumIntervalMs,
    softTokensPerMinute,
    softRequestsPerMinute,
    observedTokensLastMinute,
    observedRequestsLastMinute,
    projectedTokensNextRequest,
    requestExceedsSoftTokenLimit,
    quotaWaitMs,
    retryAfterMs,
    rateLimitStreak,
    delayMs: Math.max(minimumIntervalMs, quotaWaitMs, rateLimitWaitMs),
  };
}
