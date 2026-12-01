import type { AIProviderId } from "../types";

export type QualificationProviderFailure = {
  status?: number;
  errorCode?: string;
  retryAfterMs?: number;
};

export type QualificationSchedule = {
  minimumIntervalMs: number;
  retryAfterMs: number;
  rateLimitStreak: number;
  delayMs: number;
};

const PROVIDER_DEFAULTS: Record<AIProviderId, { intervalMs: number; backoffMs: number }> = {
  groq: { intervalMs: 2_500, backoffMs: 30_000 },
  cloudflare: { intervalMs: 1_000, backoffMs: 15_000 },
  gemini: { intervalMs: 500, backoffMs: 5_000 },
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
 * Qualification pacing is independent from model context limits. Context
 * preflight answers "can this request fit?"; this scheduler answers "when may
 * this provider be called again?" and honors the provider's Retry-After signal.
 */
export function getQualificationSchedule(
  provider: AIProviderId,
  failures: QualificationProviderFailure[],
  env: Record<string, string | undefined> = process.env,
): QualificationSchedule {
  const defaults = PROVIDER_DEFAULTS[provider];
  const prefix = "AI_QUALIFICATION_" + provider.toUpperCase();
  const minimumIntervalMs = boundedEnvInteger(
    env,
    prefix + "_MIN_INTERVAL_MS",
    defaults.intervalMs,
    0,
    30_000,
  );
  const fallbackBackoffMs = boundedEnvInteger(
    env,
    prefix + "_429_BACKOFF_MS",
    defaults.backoffMs,
    1_000,
    120_000,
  );
  const rateLimitFailures = failures.filter((failure) =>
    failure.status === 429 || failure.errorCode === "AI_RATE_LIMITED",
  );
  const latestRateLimit = rateLimitFailures.at(-1);
  const rateLimitStreak = latestRateLimit
    ? rateLimitFailures.slice(-5).length
    : 0;
  const exponentialBackoffMs = rateLimitStreak
    ? Math.min(120_000, fallbackBackoffMs * (2 ** Math.max(0, rateLimitStreak - 1)))
    : 0;
  const retryAfterMs = latestRateLimit && Number.isSafeInteger(latestRateLimit.retryAfterMs)
    ? Math.max(0, Math.min(600_000, latestRateLimit.retryAfterMs!))
    : 0;
  const rateLimitWaitMs = latestRateLimit
    ? Math.max(retryAfterMs, exponentialBackoffMs)
    : 0;
  return {
    minimumIntervalMs,
    retryAfterMs,
    rateLimitStreak,
    delayMs: Math.max(minimumIntervalMs, rateLimitWaitMs),
  };
}
