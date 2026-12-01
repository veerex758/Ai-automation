import { AIProviderError, normalizeProviderError } from "./errors";
import { InMemoryCircuitBreakerStore, SupabaseCircuitBreakerStore } from "./circuit-breaker";
import type { CircuitAdmission, CircuitPolicy, ProviderCircuitBreakerStore } from "./circuit-breaker";
import { createDefaultAIProviderRegistry } from "./registry";
import type { AIProviderRegistry } from "./registry";
import { SupabaseAIModelQualityStore } from "./quality/store";
import { applyQualityAwareRouting } from "./quality/routing";
import { routeAIRequests } from "./router";
import type { AIRoute } from "./router";
import { claimProviderAttempt, DEFAULT_AI_RETRY_POLICY, withProviderRetries } from "./retry";
import { EMPTY_AI_USAGE } from "./usage";
import { getProviderRateLimitTokens, measureSerializedAIRequest } from "./context-budget";
import type {
  AIRequestContext, AIResult, AITextRequest, AIStructuredRequest, AIToolRequest,
  AIToolOutput, AIProvider, AIProviderId,
} from "./types";

const MAX_TOTAL_PROVIDER_ATTEMPTS = 8;
const MAX_PROVIDER_ATTEMPTS_PER_OPERATION = 4;

function boundedInteger(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(env[name]);
  return Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function boundedRate(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
): number {
  const value = Number(env[name]);
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

function circuitPolicy(env: Record<string, string | undefined>): CircuitPolicy {
  return {
    failureThreshold: boundedInteger(env, "AI_CIRCUIT_FAILURE_THRESHOLD", 3, 1, 20),
    failureRateThreshold: boundedRate(env, "AI_CIRCUIT_FAILURE_RATE_THRESHOLD", 0.5),
    minimumRequests: boundedInteger(env, "AI_CIRCUIT_MINIMUM_REQUESTS", 5, 2, 100),
    windowSeconds: boundedInteger(env, "AI_CIRCUIT_WINDOW_SECONDS", 300, 30, 3600),
    baseCooldownMs: boundedInteger(env, "AI_CIRCUIT_BASE_COOLDOWN_MS", 30_000, 1_000, 300_000),
    maxCooldownMs: boundedInteger(env, "AI_CIRCUIT_MAX_COOLDOWN_MS", 300_000, 1_000, 600_000),
    authCooldownMs: boundedInteger(env, "AI_CIRCUIT_AUTH_COOLDOWN_MS", 300_000, 1_000, 600_000),
  };
}


export function getAICircuitPolicy(env: Record<string, string | undefined> = process.env): CircuitPolicy {
  return circuitPolicy(env);
}

function isCircuitFailure(error: AIProviderError): boolean {
  // The circuit is a transport/availability signal, not a workflow-quality
  // grader. A 2xx response with invalid JSON or schema still proves the
  // provider responded; those outcomes belong in model-quality metrics.

  if ([
    "AI_PROVIDER_AUTH_ERROR",
    "AI_RATE_LIMITED",
    "AI_PROVIDER_OVERLOADED",
    "AI_TIMEOUT",
    "AI_PROVIDER_UNAVAILABLE",
    "AI_NETWORK_ERROR",
  ].includes(error.code)) return true;
  const status = Number(error.providerStatus ?? error.status);
  return [408, 429, 500, 502, 503, 504].includes(status);
}

/** Public helper for authenticated provider probes; keeps health semantics identical to generation. */
export function isAIProviderAvailabilityFailure(error: AIProviderError): boolean {
  return isCircuitFailure(error);
}

function isDeadlineOrCancellation(error: AIProviderError): boolean {
  return ["AI_CANCELLED", "AI_DEADLINE_EXCEEDED"].includes(error.code);
}

/** These errors must not be routed around. In particular, safety refusals stay refusals. */
function canFailOver(error: AIProviderError): boolean {
  if (isDeadlineOrCancellation(error)) return false;
  if (error.code === "AI_INVALID_REQUEST") {
    // A provider-specific request incompatibility may be handled by a different
    // qualified provider. Generic 400s remain terminal because their cause is
    // not sufficiently understood to justify another provider attempt.
    return ["unsupported_parameter", "invalid_model", "invalid_message_format",
      "context_limit", "structured_output_rejected"].includes(error.providerMessageCategory || "");
  }
  if (["AI_SAFETY_REJECTED", "AI_UNSAFE_WORKFLOW"].includes(error.code)) {
    return error.code === "AI_UNSAFE_WORKFLOW";
  }
  const status = Number(error.providerStatus ?? error.status);
  return [
    "AI_RATE_LIMITED",
    "AI_PROVIDER_OVERLOADED",
    "AI_TIMEOUT",
    "AI_PROVIDER_UNAVAILABLE",
    "AI_NETWORK_ERROR",
    "AI_PROVIDER_AUTH_ERROR",
    "AI_INVALID_RESPONSE",
    "AI_EMPTY_RESPONSE",
    "AI_INVALID_JSON",
    "AI_INVALID_OUTPUT",
    "AI_ATTEMPT_LIMIT_REACHED",
    "AI_PROVIDER_COOLDOWN",
    "AI_REQUEST_TOO_LARGE",
  ].includes(error.code) || [408, 429, 500, 502, 503, 504].includes(status);
}

/** Try another model at the same provider only for transient infrastructure failures. */
function canUseSameProviderModelFallback(error: AIProviderError): boolean {
  if (error.retryAfterMs !== undefined && error.retryAfterMs > DEFAULT_AI_RETRY_POLICY.maxInlineWaitMs) {
    return false;
  }
  if ([
    "AI_RATE_LIMITED", "AI_PROVIDER_AUTH_ERROR", "AI_PROVIDER_UNAVAILABLE", "AI_NETWORK_ERROR",
    "AI_INVALID_REQUEST", "AI_REQUEST_TOO_LARGE", "AI_INVALID_RESPONSE", "AI_INVALID_JSON", "AI_INVALID_OUTPUT",
    "AI_SAFETY_REJECTED", "AI_UNSAFE_WORKFLOW", "AI_EMPTY_RESPONSE",
    "AI_CANCELLED", "AI_DEADLINE_EXCEEDED", "AI_ATTEMPT_LIMIT_REACHED",
    "AI_PROVIDER_COOLDOWN", "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
  ].includes(error.code)) return false;
  const status = Number(error.providerStatus ?? error.status);
  return error.code === "AI_TIMEOUT" || [408, 500, 502, 503, 504].includes(status);
}

function providerContext(
  context: AIRequestContext,
  provider: AIProviderId,
  fallbackUsed: boolean,
): AIRequestContext {
  return {
    ...context,
    // Normal user generation gets one bounded 12s Cloudflare attempt. This
    // covers successful staging responses observed at ~9.5s while preserving
    // the shared operation deadline and the route's time for qualified failover.
    // Operator qualification remains separately bounded at 25s per probe.
    timeoutMs: provider === "cloudflare"
      ? Math.min(context.timeoutMs ?? (context.qualificationProbe ? 25_000 : 12_000),
          context.qualificationProbe ? 25_000 : 12_000)
      : context.timeoutMs,
    fallbackUsed,
    onProviderAttempt: (attempt) => {
      try {
        context.onProviderAttempt?.({
          ...attempt,
          provider,
          fallbackUsed: attempt.fallbackUsed || fallbackUsed,
        });
      } catch {
        // Diagnostics never affect execution or retry decisions.
      }
    },
  };
}

function retryPolicyForProvider(provider: AIProviderId, qualificationProbe = false) {
  if (provider === "cloudflare") {
    // Normal generation makes one bounded attempt, then immediately hands
    // control to the next qualified provider. Qualification gets one retry
    // only to test recovery from its deliberately injected transient failure.
    return {
      ...DEFAULT_AI_RETRY_POLICY,
      maxAttempts: qualificationProbe ? 2 : 1,
      maxRateLimitRetries: 0,
      baseDelayMs: 0,
      maxInlineWaitMs: 0,
    };
  }
  if (provider === "groq") {
    // One short 429 retry at most. Respect Retry-After only when it fits inside
    // this budget; otherwise hand control back to the gateway for safe routing.
    return { ...DEFAULT_AI_RETRY_POLICY, maxAttempts: 2, maxRateLimitRetries: 1, baseDelayMs: 250, maxInlineWaitMs: 1_000 };
  }
  return DEFAULT_AI_RETRY_POLICY;
}

function circuitUnavailableError(provider: AIProviderId): AIProviderError {
  return new AIProviderError({
    provider,
    code: "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
    status: 503,
    message: "Shared AI provider health storage is unavailable.",
  });
}

function cooldownError(provider: AIProviderId, retryAfterMs: number): AIProviderError {
  return new AIProviderError({
    provider,
    code: "AI_PROVIDER_COOLDOWN",
    status: 503,
    retryAfterMs: Math.max(1, retryAfterMs),
    message: "AI provider is temporarily excluded by its shared health circuit.",
  });
}

const defaultRegistry = createDefaultAIProviderRegistry();

export function createAIGateway(
  registry: AIProviderRegistry = defaultRegistry,
  env: Record<string, string | undefined> = process.env,
  suppliedCircuitStore?: ProviderCircuitBreakerStore,
  suppliedQualityStore?: import("./quality/types").AIModelQualityStore,
  circuitScopeKey = "platform",
) {
  // Unit tests/local isolated runs use deterministic memory. Every deployed
  // server environment uses shared Supabase state, not a Vercel instance map.
  const circuitStore = suppliedCircuitStore ?? (
    env.NODE_ENV === "test"
      ? new InMemoryCircuitBreakerStore()
      : new SupabaseCircuitBreakerStore(circuitScopeKey)
  );
  const policy = circuitPolicy(env);
  const qualityStore = suppliedQualityStore ?? (
    env.NODE_ENV === "test" ? undefined : new SupabaseAIModelQualityStore()
  );

  const routePlanCache = new Map<string, Promise<AIRoute[]>>();
  async function resolveRoutes(task: AIRequestContext["task"], excludedProviders: AIProviderId[] = []) {
    const excluded = [...new Set(excludedProviders)].sort();
    const cacheKey = task + ":" + excluded.join(",");
    let routePlan = routePlanCache.get(cacheKey);
    if (!routePlan) {
      routePlan = (async () => {
        const baseRoutes = routeAIRequests(task, registry, env, excluded);
        // Production applies persistent qualification before choosing any fallback.
        return qualityStore
          ? applyQualityAwareRouting(
            baseRoutes,
            task,
            qualityStore,
            env.AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION === "true",
            (env.AI_PRIMARY_PROVIDER || "gemini").trim().toLowerCase() as AIProviderId,
          )
          : baseRoutes;
      })();
      routePlanCache.set(cacheKey, routePlan);
    }
    try {
      return await routePlan;
    } catch (error) {
      routePlanCache.delete(cacheKey);
      throw error;
    }
  }

  async function execute<T>(
    inputContext: AIRequestContext,
    requestForSizing: AITextRequest & { schema?: unknown; tools?: unknown },
    invoke: (provider: AIProvider, model: string, attemptContext: AIRequestContext) => Promise<AIResult<T>>,
    structuredRequest = false,
  ): Promise<AIResult<T> & { fallbackUsed: boolean }> {
    const deadlineAt = inputContext.deadlineAt ?? inputContext.attemptBudget?.deadlineAt ?? Date.now() + 30_000;
    const context = inputContext.attemptBudget
      ? inputContext
      : {
        ...inputContext,
        deadlineAt,
        attemptBudget: {
          remainingProviderAttempts: MAX_TOTAL_PROVIDER_ATTEMPTS,
          totalProviderAttempts: 0,
          deadlineAt,
        },
      };
    const operationBudget = context.attemptBudget!;
    const outputTokenBudget = requestForSizing.maxOutputTokens ?? 2200;
    operationBudget.maxProviderAttempts = Math.min(
      operationBudget.maxProviderAttempts ?? MAX_TOTAL_PROVIDER_ATTEMPTS,
      MAX_TOTAL_PROVIDER_ATTEMPTS,
    );
    operationBudget.maxAttemptsPerProvider = Math.min(
      operationBudget.maxAttemptsPerProvider ?? MAX_PROVIDER_ATTEMPTS_PER_OPERATION,
      MAX_PROVIDER_ATTEMPTS_PER_OPERATION,
    );
    if (operationBudget.remainingProviderAttempts <= 0 ||
        (operationBudget.totalProviderAttempts ?? 0) >= operationBudget.maxProviderAttempts) {
      throw new AIProviderError({
        provider: "gemini",
        code: "AI_ATTEMPT_LIMIT_REACHED",
        message: "AI operation provider attempt limit was reached.",
      });
    }

    const providerAttemptCounts = operationBudget.providerAttempts ?? {};
    const excludedProviders = [
      ...(context.excludedProviders ?? []),
      ...registry.list()
        .filter((provider) =>
          (providerAttemptCounts[provider.id] ?? 0) >= operationBudget.maxAttemptsPerProvider!,
        )
        .map((provider) => provider.id),
    ];
    const routes = await resolveRoutes(context.task, [...new Set(excludedProviders)]);
    let lastError: AIProviderError | undefined;
    const configuredPrimaryProvider = (env.AI_PRIMARY_PROVIDER || "gemini").trim().toLowerCase();

    for (let routeIndex = 0; routeIndex < routes.length; routeIndex += 1) {
      const route = routes[routeIndex];
      const provider = route.provider;
      const configuredModels = [route.primaryModel, ...route.fallbackModels];
      let eligibleModels = configuredModels;
      if (structuredRequest && provider.serializeStructuredRequest) {
        const structuredInput = {
          ...requestForSizing,
          maxOutputTokens: outputTokenBudget,
        } as AIStructuredRequest<unknown>;
        eligibleModels = configuredModels.filter((model) => {
          const serializedBody = provider.serializeStructuredRequest!(structuredInput, model);
          return measureSerializedAIRequest(
            provider.id,
            model,
            serializedBody,
            outputTokenBudget,
            getProviderRateLimitTokens(provider.id, model, env),
          ).fitsContext;
        });
      }
      if (eligibleModels.length === 0) {
        lastError = new AIProviderError({
          provider: provider.id,
          code: "AI_REQUEST_TOO_LARGE",
          status: 413,
          providerModel: route.primaryModel,
          message: "No configured model for this provider can fit the serialized AI request within its context or configured account token budget.",
        });
        continue;
      }
      const selectedModel = eligibleModels[0];
      const providerFallback = route.selectedFallbackModel === true ||
        provider.id !== configuredPrimaryProvider ||
        selectedModel !== route.primaryModel;

      // A 413 is not routed into a different provider unless that exact target
      // model is known to fit. The request-specific filter above selects only
      // fitting same-provider models before any dispatch.

      if (context.signal?.aborted) {
        throw new AIProviderError({ provider: provider.id, code: "AI_CANCELLED", message: "AI request was cancelled." });
      }
      const currentDeadline = context.deadlineAt ?? context.attemptBudget?.deadlineAt;
      if (currentDeadline !== undefined && currentDeadline <= Date.now()) {
        throw new AIProviderError({ provider: provider.id, code: "AI_DEADLINE_EXCEEDED", message: "AI operation deadline was reached." });
      }
      if (context.attemptBudget &&
          (context.attemptBudget.remainingProviderAttempts <= 0 ||
            (context.attemptBudget.maxProviderAttempts !== undefined &&
              (context.attemptBudget.totalProviderAttempts ?? 0) >= context.attemptBudget.maxProviderAttempts))) {
        throw new AIProviderError({ provider: provider.id, code: "AI_ATTEMPT_LIMIT_REACHED", message: "AI provider attempt limit was reached." });
      }

      let admission: CircuitAdmission;
      try {
        admission = await circuitStore.acquire(provider.id, policy, circuitScopeKey);
      } catch {
        // Never bypass shared-health storage failure with an uncoordinated local request.
        throw circuitUnavailableError(provider.id);
      }
      if (!admission.allowed) {
        lastError = cooldownError(provider.id, admission.retryAfterMs);
        continue;
      }

      let circuitOpenedDuringOperation = false;
      const invokeWithCircuit = async (
        model: string,
        attemptContext: AIRequestContext,
        allowSameRequestFallback = false,
      ): Promise<AIResult<T>> => {
        // The admission was granted before this logical request started. If
        // its primary model itself opens the circuit, permit one explicitly
        // configured alternate model within that same request. The circuit
        // stays open for every subsequent operation.
        if (circuitOpenedDuringOperation && !allowSameRequestFallback) {
          throw cooldownError(provider.id, admission.retryAfterMs || policy.baseCooldownMs);
        }

        let result: AIResult<T>;
        try {
          result = await invoke(provider, model, attemptContext);
        } catch (caught) {
          const error = normalizeProviderError(caught, provider.id, context.signal);
          // This circuit measures transport availability. A provider 2xx with
          // invalid JSON/schema is a model-quality failure, not an outage.
          const countAsFailure = isCircuitFailure(error);
          let snapshot;
          try {
            snapshot = await circuitStore.record(provider.id, {
              success: !countAsFailure,
              statusCode: error.providerStatus ?? error.status ?? 200,
              retryAfterMs: error.retryAfterMs,
              probe: admission.probe,
              policy,
            }, circuitScopeKey);
          } catch {
            throw circuitUnavailableError(provider.id);
          }
          if (!countAsFailure) throw caught;
          // Preserve the gateway's one bounded 429 Retry-After retry for the
          // already-admitted operation. The persistent circuit still excludes
          // subsequent requests from other Vercel instances.
          if (error.code === "AI_RATE_LIMITED" || Number(error.providerStatus ?? error.status) === 429) {
            throw caught;
          }
          if (snapshot.state === "open") {
            // Keep the original provider failure visible to the one-time
            // same-provider fallback and cross-provider failover handlers.
            // The open circuit still blocks every later request and any
            // additional primary-model retry in this logical operation.
            circuitOpenedDuringOperation = true;
          }
          throw caught;
        }

        try {
          await circuitStore.record(provider.id, {
            success: true,
            probe: admission.probe,
            policy,
          }, circuitScopeKey);
        } catch {
          throw circuitUnavailableError(provider.id);
        }
        return result;
      };

      try {
        let result: AIResult<T>;
        try {
          if (admission.probe) {
            // A half-open lease permits one real health probe, no retry burst,
            // and no alternate model on the same provider.
            const probeAttempt = claimProviderAttempt(provider.id, context);
            result = await invokeWithCircuit(
              selectedModel,
              providerContext({ ...context, providerAttempt: probeAttempt }, provider.id, providerFallback),
            );
          } else {
            result = await withProviderRetries(
              provider.id,
              providerContext(context, provider.id, providerFallback),
              (attemptContext) => invokeWithCircuit(selectedModel, attemptContext),
              retryPolicyForProvider(provider.id, context.qualificationProbe === true),
            );
          }
        } catch (caught) {
          let error = normalizeProviderError(caught, provider.id, context.signal);
          const sameProviderFallback = eligibleModels.find((model) => model !== selectedModel);
          const fallbackAfterCurrentOperationOpenedCircuit =
            circuitOpenedDuringOperation && error.code === "AI_PROVIDER_COOLDOWN";
          if (!admission.probe && sameProviderFallback &&
              (canUseSameProviderModelFallback(error) || fallbackAfterCurrentOperationOpenedCircuit)) {
            try {
              const fallbackAttempt = claimProviderAttempt(provider.id, context);
              const fallbackContext = providerContext({
                ...context,
                providerAttempt: fallbackAttempt,
              }, provider.id, true);
              result = await invokeWithCircuit(sameProviderFallback, fallbackContext, true);
              return {
                ...result,
                usage: result.usage ?? EMPTY_AI_USAGE,
                fallbackUsed: true,
              };
            } catch (fallbackError) {
              error = normalizeProviderError(fallbackError, provider.id, context.signal);
            }
          }

          if (!canFailOver(error)) throw error;
          lastError = error;
          if (context.signal?.aborted || (currentDeadline !== undefined && currentDeadline <= Date.now())) {
            throw new AIProviderError({
              provider: provider.id,
              code: context.signal?.aborted ? "AI_CANCELLED" : "AI_DEADLINE_EXCEEDED",
              message: "AI request stopped before another provider could be attempted.",
            });
          }
          continue;
        }

        return {
          ...result,
          usage: result.usage ?? EMPTY_AI_USAGE,
          fallbackUsed: providerFallback || result.fallbackUsed === true,
        };
      } catch (caught) {
        const error = normalizeProviderError(caught, provider.id, context.signal);
        if (!canFailOver(error)) throw error;
        lastError = error;
      }
    }

    throw lastError ?? new AIProviderError({
      provider: "gemini",
      code: "AI_PROVIDER_ERROR",
      message: "All eligible AI providers failed.",
    });
  }

  return {
    generateText(request: AITextRequest, context: AIRequestContext) {
      return execute(context, request, (provider, model, attemptContext) => provider.generateText({ ...request, model }, attemptContext));
    },
    generateStructured<T>(request: AIStructuredRequest<T>, context: AIRequestContext) {
      return execute(context, request, (provider, model, attemptContext) => provider.generateStructured({ ...request, model }, attemptContext), true);
    },
    generateWithTools(request: AIToolRequest, context: AIRequestContext) {
      return execute<AIToolOutput>(context, request, (provider, model, attemptContext) => provider.generateWithTools({ ...request, model }, attemptContext));
    },
    async getRequestBudgets(
      request: AIStructuredRequest<unknown>,
      context: Pick<AIRequestContext, "task" | "excludedProviders">,
    ) {
      const routes = await resolveRoutes(context.task, context.excludedProviders ?? []);
      const outputTokenBudget = request.maxOutputTokens ?? 2200;
      const budgets = [];
      for (const route of routes) {
        const models = [route.primaryModel, ...route.fallbackModels];
        for (const model of models) {
          const modelRequest = { ...request, model, maxOutputTokens: outputTokenBudget };
          // Each bundled provider exposes the same pure request serializer that
          // its network adapter uses. This keeps preflight byte/token estimates
          // aligned with the exact JSON body that will be dispatched.
          const serializedRequest = route.provider.serializeStructuredRequest
            ? route.provider.serializeStructuredRequest(modelRequest, model)
            : JSON.stringify({
              model,
              messages: [
                ...(request.systemPrompt ? [{ role: "system", content: request.systemPrompt }] : []),
                { role: "user", content: request.prompt },
              ],
            });
          budgets.push({
            provider: route.provider.id,
            model,
            serializationExact: typeof route.provider.serializeStructuredRequest === "function",
            ...measureSerializedAIRequest(
              route.provider.id,
              model,
              serializedRequest,
              outputTokenBudget,
              getProviderRateLimitTokens(route.provider.id, model, env),
            ),
          });
        }
      }
      return budgets;
    },
    listProviders() {
      return registry.list().map((provider) => ({
        id: provider.id,
        configured: provider.isConfigured(),
        healthState: env.NODE_ENV === "test" ? "test-memory" as const : "shared-persistent" as const,
        capabilities: provider.capabilities,
      }));
    },
  };
}

export const aiGateway = createAIGateway();
