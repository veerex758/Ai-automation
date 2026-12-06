import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AIProviderError } from "../lib/ai/errors";
import { createAIGateway } from "../lib/ai/gateway";
import { InMemoryCircuitBreakerStore, DEFAULT_CIRCUIT_POLICY } from "../lib/ai/circuit-breaker";
import { createDefaultAIProviderRegistry, AIProviderRegistry } from "../lib/ai/registry";
import { routeAIRequest, routeAIRequests } from "../lib/ai/router";
import { retryDelayMs } from "../lib/ai/retry";
import { createGeminiProvider } from "../lib/ai/providers/gemini";
import { createGroqProvider } from "../lib/ai/providers/groq";
import { createCloudflareProvider } from "../lib/ai/providers/cloudflare";
import { measureSerializedAIRequest } from "../lib/ai/context-budget";
import { validateWorkflowPlannerEnvelope, WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } from "../lib/ai/validation/workflow-schema";
import { AI_QUALITY_BENCHMARK_VERSION, AI_QUALITY_THRESHOLDS } from "../lib/ai/quality/policy";
import { getAIQualityDatasetSha256 } from "../lib/ai/quality/benchmark-dataset";
import { getQualificationSchedule } from "../lib/ai/quality/provider-scheduler";
import type { AIModelQualification, AIModelQualityStore } from "../lib/ai/quality/types";

const env = {
  NODE_ENV: "test",
  GEMINI_API_KEY: "test-gemini-secret",
  GEMINI_AI_MODEL: "gemini-3.8-flash",
  GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite",
};

const context = {
  task: "workflow_generation" as const,
  operationId: "123e4567-e89b-42d3-a456-426614174000",
  timeoutMs: 2_000,
};

function fakeFetch(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return async () => new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

test("workflow planner schema accepts clarification-only responses but rejects partial graphs", () => {
  const clarification = {
    status: "needs_clarification",
    registrySteps: [],
    edges: [],
    clarificationQuestions: ["Which event should start the workflow?"],
  };
  assert.deepEqual(validateWorkflowPlannerEnvelope(clarification, "registry", "gemini"), clarification);
  assert.equal(WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA.required.includes("status"), true);
  assert.equal(WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA.required.includes("clarificationQuestions"), true);

  assert.throws(() => validateWorkflowPlannerEnvelope({
    ...clarification,
    registrySteps: [{ id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {} }],
  }, "registry", "gemini"));

  assert.throws(() => validateWorkflowPlannerEnvelope({
    ...clarification,
    clarificationQuestions: [],
  }, "registry", "gemini"));

  const ready = {
    status: "ready",
    registrySteps: [{ id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {} }],
    edges: [],
    clarificationQuestions: [],
  };
  assert.deepEqual(validateWorkflowPlannerEnvelope(ready, "registry", "gemini"), ready);
});

test("workflow generator delegates to the gateway without reading provider credentials itself", async () => {
  const { generateWorkflow } = await import("../lib/workflows/ai-workflow-generator.cjs");
  let receivedTask = "";
  const result = await generateWorkflow({
    prompt: "Start manually.",
    nodeCatalog: [],
    mode: "registry",
    env: { NODE_ENV: "test" },
    onProviderAttempt: () => undefined,
    gatewayGenerateStructured: async (request: { task: string }) => {
      receivedTask = request.task;
      return {
        parsed: {
          registrySteps: [{ id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {} }],
          edges: [],
        },
        modelUsed: "gemini-3.8-flash",
        fallbackUsed: false,
        usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11 },
      };
    },
  });

  assert.equal(receivedTask, "workflow_generation");
  assert.equal(result.providerModelUsed, "gemini-3.8-flash");
  assert.deepEqual(result.providerUsage, { inputTokens: 7, outputTokens: 4, totalTokens: 11 });
  assert.equal(result.saved, false);
  assert.equal(result.executed, false);
});

test("Gemini adapter implements structured generation and normalizes usage", async () => {
  let requestBody: Record<string, unknown> | undefined;
  let requestOperationId = "";
  const provider = createGeminiProvider({
    env,
    fetchImpl: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requestOperationId = String((init?.headers as Record<string, string>)["X-Rexnora-Operation-Id"]);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"registrySteps":[{"id":"start"}],"edges":[]}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20 },
      }), { status: 200, headers: { "x-goog-request-id": "gemini-test-request" } });
    },
  });

  const result = await provider.generateStructured({
    systemPrompt: "Return a workflow plan.",
    prompt: "Start manually.",
    schema: { type: "object" },
  }, context);

  assert.deepEqual(result.output, { registrySteps: [{ id: "start" }], edges: [] });
  assert.equal(result.provider, "gemini");
  assert.equal(result.model, "gemini-3.8-flash");
  assert.equal(result.requestId, "gemini-test-request");
  assert.equal(requestOperationId, context.operationId);
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 9, totalTokens: 20 });
  assert.deepEqual(requestBody?.response_format, { type: "json_object" });
  assert.equal((requestBody?.messages as Array<{ role: string }>)[0].role, "system");
});

test("Gemini records token usage when structured-output validation rejects malformed model output", async () => {
  const diagnostics: Array<{
    status: number; errorCode?: string; inputTokens?: number; outputTokens?: number; totalTokens?: number;
  }> = [];
  const provider = createGeminiProvider({
    env,
    fetchImpl: fakeFetch({
      choices: [{ message: { content: "not-json" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20 },
    }),
  });
  await assert.rejects(
    provider.generateStructured(
      { prompt: "Return JSON." },
      {
        ...context,
        onProviderAttempt: (event) => diagnostics.push({
          status: event.status, errorCode: event.errorCode,
          inputTokens: event.inputTokens, outputTokens: event.outputTokens, totalTokens: event.totalTokens,
        }),
      },
    ),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_INVALID_JSON",
  );
  assert.deepEqual(diagnostics, [{
    status: 200, errorCode: "AI_INVALID_JSON", inputTokens: 11, outputTokens: 9, totalTokens: 20,
  }]);
});

test("Groq records token usage when structured-output validation rejects malformed model output", async () => {
  const diagnostics: Array<{
    status: number; errorCode?: string; inputTokens?: number; outputTokens?: number; totalTokens?: number;
  }> = [];
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: fakeFetch({
      choices: [{ message: { content: "not-json" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    }),
  });
  await assert.rejects(
    provider.generateStructured(
      { prompt: "Return JSON." },
      {
        ...context,
        onProviderAttempt: (event) => diagnostics.push({
          status: event.status, errorCode: event.errorCode,
          inputTokens: event.inputTokens, outputTokens: event.outputTokens, totalTokens: event.totalTokens,
        }),
      },
    ),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_INVALID_JSON",
  );
  assert.deepEqual(diagnostics, [{
    status: 200, errorCode: "AI_INVALID_JSON", inputTokens: 7, outputTokens: 5, totalTokens: 12,
  }]);
});

test("Gemini adapter strips unsupported schema keywords from tools while preserving server-side validation", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const provider = createGeminiProvider({
    env,
    fetchImpl: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "call_1",
              type: "function",
              function: { name: "workflow.list", arguments: '{"limit":5}' },
            }],
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 4, completion_tokens: 3 },
      }), { status: 200 });
    },
  });

  const result = await provider.generateWithTools({
    prompt: "List recent workflows.",
    tools: [{
      name: "workflow.list",
      description: "List workflows",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          filter: {
            type: "object",
            additionalProperties: false,
            properties: { status: { type: "string" } },
          },
        },
      },
    }, {
      name: "integration_list",
      description: "List app connection status",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    }],
  }, { ...context, task: "agent_tool_calling" });

  const sentTools = requestBody?.tools as Array<{ function?: { parameters?: Record<string, unknown> } }>;
  const sentParameters = sentTools[0]?.function?.parameters as Record<string, unknown>;
  const sentFilter = (sentParameters.properties as Record<string, Record<string, unknown>>).filter;
  assert.equal("additionalProperties" in sentParameters, false);
  assert.equal("additionalProperties" in sentFilter, false);
  assert.equal("parameters" in (sentTools[1]?.function ?? {}), false);
  assert.equal(result.output.toolCalls.length, 1);
  assert.equal(result.output.toolCalls[0].name, "workflow.list");
  assert.deepEqual(result.output.toolCalls[0].arguments, { limit: 5 });
});


test("provider-specific 400 parameters are classified for safe alternate routing", async () => {
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => new Response(JSON.stringify({
      error: {
        message: "Unsupported parameter: response_format",
        type: "invalid_request_error",
        param: "response_format",
      },
    }), { status: 400, headers: { "x-request-id": "groq-unsupported-param-1" } }),
  });
  let attempt: import("../lib/ai/types").AIProviderAttempt | undefined;
  await assert.rejects(
    provider.generateStructured(
      { prompt: "Return JSON." },
      { ...context, onProviderAttempt: (value) => { attempt = value; } },
    ),
    (error: unknown) => error instanceof AIProviderError &&
      error.code === "AI_INVALID_REQUEST" &&
      error.providerParam === "response_format" &&
      error.providerMessageCategory === "unsupported_parameter" &&
      error.providerMessage === "Unsupported parameter: response_format",
  );
  assert.equal(attempt?.providerParam, "response_format");
  assert.equal(attempt?.providerMessageCategory, "unsupported_parameter");
  assert.equal(attempt?.providerType, "invalid_request_error");
  assert.equal(attempt?.providerRequestId, "groq-unsupported-param-1");
});

test("provider HTTP errors are standardized and preserve safe retry metadata", async () => {
  const provider = createGeminiProvider({
    env,
    fetchImpl: fakeFetch({ error: { message: "must not be surfaced" } }, 429, {
      "retry-after": "2",
      "x-request-id": "safe-provider-request",
    }),
  });

  await assert.rejects(
    provider.generateText({ prompt: "Hello" }, { ...context, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError &&
      error.code === "AI_RATE_LIMITED" && error.status === 429 &&
      error.retryAfterMs === 2_000 && error.providerRequestId === "safe-provider-request",
  );
});

test("Gemini cancellation and missing credentials fail with standard error codes", async () => {
  const missing = createGeminiProvider({ env: { NODE_ENV: "test" }, fetchImpl: fakeFetch({}) });
  await assert.rejects(
    missing.generateText({ prompt: "Hello" }, { ...context, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_NOT_CONFIGURED",
  );

  const controller = new AbortController();
  controller.abort();
  const provider = createGeminiProvider({ env, fetchImpl: fakeFetch({}) });
  await assert.rejects(
    provider.generateText({ prompt: "Hello" }, { ...context, signal: controller.signal, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_CANCELLED",
  );
});

test("Gemini short connection probes reserve output tokens by disabling thinking", async () => {
  let sent: Record<string, unknown> = {};
  const provider = createGeminiProvider({
    env,
    fetchImpl: async (_input, init) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 1, total_tokens: 1 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const result = await provider.generateText({
    prompt: "Reply OK.", maxOutputTokens: 64, reasoningEffort: "none",
  }, { ...context, task: "summarization" });
  assert.equal(sent.max_tokens, 64);
  assert.equal(sent.reasoning_effort, "none");
  assert.equal(result.output, "OK");
});

test("default routing prefers configured Gemini and retains Groq as an alternate", () => {
  const registry = createDefaultAIProviderRegistry(env);
  const route = routeAIRequest("workflow_generation", registry, env);
  assert.equal(route.provider.id, "gemini");
  assert.equal(route.primaryModel, "gemini-3.8-flash");
  assert.deepEqual(route.fallbackModels, ["gemini-3.5-flash-lite"]);
  assert.deepEqual(registry.list().map((provider) => provider.id), ["gemini", "groq", "cloudflare"]);
});

test("failover order remains reversible when Groq or Cloudflare is configured as primary", () => {
  const groqEnv = { ...env, GROQ_API_KEY: "test-groq-secret", AI_PRIMARY_PROVIDER: "groq" };
  const groqRegistry = new AIProviderRegistry();
  groqRegistry.register(createGeminiProvider({ env }));
  groqRegistry.register(createGroqProvider({ env: groqEnv }));
  assert.deepEqual(
    routeAIRequests("summarization", groqRegistry, groqEnv).map((route) => route.provider.id),
    ["groq", "gemini"],
  );
});

test("retry delay honors Retry-After as a minimum while preserving jittered backoff", () => {
  const policy = { maxAttempts: 3, maxRateLimitRetries: 1, baseDelayMs: 500, maxInlineWaitMs: 6_000 };
  assert.equal(retryDelayMs(3, 1_750, policy, () => 0), 1_750);
  assert.equal(retryDelayMs(3, 0, policy, () => 0.5), 1_000);
});

test("Groq and Cloudflare require their server credentials and Cloudflare uses the Workers AI compatible endpoint", async () => {
  const groq = createGroqProvider({ env: { NODE_ENV: "test" } });
  const cloudflareMissing = createCloudflareProvider({ env: { NODE_ENV: "test" } });
  assert.equal(groq.isConfigured(), false);
  assert.equal(groq.capabilities.structuredOutput, true);
  assert.equal(groq.capabilities.toolCalling, true);
  assert.equal(cloudflareMissing.isConfigured(), false);
  assert.equal(cloudflareMissing.capabilities.structuredOutput, true);
  assert.equal(cloudflareMissing.capabilities.toolCalling, true);
  await assert.rejects(
    groq.generateText({ prompt: "No key." }, { ...context, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_NOT_CONFIGURED",
  );
  await assert.rejects(
    cloudflareMissing.generateText({ prompt: "No key." }, { ...context, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_NOT_CONFIGURED",
  );

  let requestedUrl = "";
  let authorization = "";
  let requestBody: Record<string, unknown> | undefined;
  const accountId = "a".repeat(32);
  const cloudflare = createCloudflareProvider({
    env: {
      NODE_ENV: "test",
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
      CLOUDFLARE_AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    },
    fetchImpl: async (input, init) => {
      requestedUrl = String(input);
      authorization = String((init?.headers as Record<string, string>)?.Authorization);
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return fakeFetch({
        choices: [{ message: { content: "Cloudflare answered." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
      })();
    },
  });
  assert.equal(cloudflare.isConfigured(), true);
  const result = await cloudflare.generateText({ prompt: "Test Workers AI." }, context);
  assert.equal(result.provider, "cloudflare");
  assert.equal(result.output, "Cloudflare answered.");
  assert.equal(result.model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(requestedUrl, "https://api.cloudflare.com/client/v4/accounts/" + accountId + "/ai/v1/chat/completions");
  assert.equal(authorization, "Bearer test-cloudflare-token");
  assert.equal(requestBody?.model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  assert.equal(requestBody?.max_tokens, 1600);
});
test("one Gemini 503 attempt falls back to qualified Groq on the same logical operation", async () => {
  const operationId = context.operationId;
  const requestedOperationIds: string[] = [];
  const attemptedProviders: string[] = [];
  let geminiCalls = 0;
  let groqCalls = 0;

  const goodMetrics = {
    schemaValidRate: 1,
    workflowGraphCorrectness: 1,
    toolCallAccuracy: null,
    taskAccuracy: .99,
    p95LatencyMs: 900,
    costPerSuccessfulOperationUsd: .001,
    recoveryRate: 1,
    successfulOperations: 20,
  };
  const fallbackMetrics = {
    schemaValidRate: .99,
    workflowGraphCorrectness: .96,
    toolCallAccuracy: null,
    taskAccuracy: .95,
    p95LatencyMs: 1500,
    costPerSuccessfulOperationUsd: .002,
    recoveryRate: .75,
    successfulOperations: 19,
  };
  const qualify = (provider: "gemini" | "groq", model: string, metrics: typeof goodMetrics): AIModelQualification => ({
    provider,
    model,
    task: "workflow_generation",
    benchmarkVersion: AI_QUALITY_BENCHMARK_VERSION,
    datasetSha256: getAIQualityDatasetSha256("workflow_generation"),
    sampleCount: 20,
    recoverySampleCount: 4,
    metrics,
    thresholds: AI_QUALITY_THRESHOLDS.workflow_generation,
    eligible: true,
    evaluatedAt: new Date().toISOString(),
  });
  const qualifications = [
    qualify("gemini", "gemini-3.8-flash", goodMetrics),
    qualify("groq", "openai/gpt-oss-120b", fallbackMetrics),
  ];
  const qualityStore: AIModelQualityStore = {
    listEligibleModels: async () => qualifications,
    recordEvaluation: async () => ({ eligible: true, reasons: [] }),
  };

  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async (_input, init) => {
      geminiCalls += 1;
      requestedOperationIds.push(String((init?.headers as Record<string,string>)["X-Rexnora-Operation-Id"]));
      return new Response(JSON.stringify({ error: { status: "UNAVAILABLE" } }), {
        status: 503,
        headers: { "Retry-After": "60" },
      });
    },
  }));
  const groqEnv = { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" };
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: async (_input, init) => {
      groqCalls += 1;
      requestedOperationIds.push(String((init?.headers as Record<string,string>)["X-Rexnora-Operation-Id"]));
      return fakeFetch({
        choices: [{ message: { content: '{"registrySteps":[{"id":"trigger"}],"edges":[]}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
      })();
    },
  }));

  const gateway = createAIGateway(
    registry,
    { ...env, ...groqEnv, AI_CIRCUIT_FAILURE_THRESHOLD: "4" },
    new InMemoryCircuitBreakerStore(),
    qualityStore,
  );
  const budget = { remainingProviderAttempts: 5, totalProviderAttempts: 0, deadlineAt: Date.now() + 10_000 };
  const result = await gateway.generateStructured(
    { prompt: "Return a valid workflow draft." },
    {
      ...context,
      operationId,
      attemptBudget: budget,
      deadlineAt: budget.deadlineAt,
      onProviderAttempt: (event) => { if (event.provider) attemptedProviders.push(event.provider); },
    },
  );

  assert.equal(geminiCalls, 1);
  assert.equal(groqCalls, 1);
  assert.deepEqual(attemptedProviders, ["gemini", "groq"]);
  assert.deepEqual(requestedOperationIds, [operationId, operationId]);
  assert.equal(result.provider, "groq");
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.usage.totalTokens, 10);
  assert.equal(budget.totalProviderAttempts, 2);
  assert.equal(budget.remainingProviderAttempts, 3);
});

test("gateway uses the same registry and operation context for a successful structured request", async () => {
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: fakeFetch({
      choices: [{ message: { content: '{"accepted":true}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 1 },
    }),
  }));
  const gateway = createAIGateway(registry, env);
  const budget = { remainingProviderAttempts: 3, totalProviderAttempts: 0, deadlineAt: Date.now() + 5_000 };
  const result = await gateway.generateStructured(
    { systemPrompt: "Return a JSON object.", prompt: "Confirm." },
    { ...context, attemptBudget: budget, deadlineAt: budget.deadlineAt },
  );

  assert.deepEqual(result.output, { accepted: true });
  assert.equal(result.provider, "gemini");
  assert.equal(result.fallbackUsed, false);
  assert.equal(budget.remainingProviderAttempts, 2);
  assert.equal(budget.totalProviderAttempts, 1);
});

test("gateway retries transient overloads, then uses the approved Gemini model fallback", async () => {
  const calls: string[] = [];
  const operationIds: string[] = [];
  const attemptEvents: Array<{ model: string; status: number; fallbackUsed: boolean }> = [];
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env: {
      ...env,
      GEMINI_AI_MODEL: "gemini-3.8-flash",
      GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite",
    },
    fetchImpl: async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { model: string };
      calls.push(request.model);
      operationIds.push(String((init?.headers as Record<string, string>)["X-Rexnora-Operation-Id"]));
      if (request.model === "gemini-3.8-flash") {
        return new Response(JSON.stringify({ error: { status: "UNAVAILABLE" } }), { status: 503 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"valid":true}' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }), { status: 200 });
    },
  }));
  const circuitStore = new InMemoryCircuitBreakerStore();
  const gateway = createAIGateway(registry, {
    ...env,
    GEMINI_AI_MODEL: "gemini-3.8-flash",
    GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite",
  }, circuitStore);
  const budget = { remainingProviderAttempts: 5, totalProviderAttempts: 0, deadlineAt: Date.now() + 15_000 };
  const result = await gateway.generateStructured(
    { prompt: "Return a JSON object." },
    {
      ...context,
      attemptBudget: budget,
      deadlineAt: budget.deadlineAt,
      onProviderAttempt: (event) => attemptEvents.push({
        model: event.model, status: event.status, fallbackUsed: event.fallbackUsed,
      }),
    },
  );

  assert.deepEqual(calls, ["gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite"]);
  assert.deepEqual(operationIds, Array(4).fill(context.operationId));
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.model, "gemini-3.5-flash-lite");
  assert.equal(result.usage.totalTokens, 7);
  assert.equal(budget.totalProviderAttempts, 4);
  assert.equal(budget.remainingProviderAttempts, 1);
  assert.equal(attemptEvents.at(-1)?.fallbackUsed, true);
  const afterFallback = await circuitStore.acquire("gemini", DEFAULT_CIRCUIT_POLICY);
  assert.equal(afterFallback.allowed, false,
    "the one same-request fallback must not close the circuit for subsequent requests");
});

test("gateway never uses the Gemini model fallback after a rate-limit response", async () => {
  const calls: string[] = [];
  const attemptNumbers: number[] = [];
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env: {
      ...env,
      GEMINI_AI_MODEL: "gemini-3.8-flash",
      GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite",
    },
    fetchImpl: async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { model: string };
      calls.push(request.model);
      return new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }), {
        status: 429,
        headers: { "Retry-After": "0" },
      });
    },
  }));
  const gateway = createAIGateway(registry, {
    ...env,
    GEMINI_AI_MODEL: "gemini-3.8-flash",
    GEMINI_FALLBACK_MODEL: "gemini-3.5-flash-lite",
  });
  await assert.rejects(
    gateway.generateText(
      { prompt: "Wait." },
      {
        ...context,
        task: "summarization",
        onProviderAttempt: (event) => attemptNumbers.push(event.attempt),
      },
    ),
    (error: unknown) => error instanceof AIProviderError &&
      error.code === "AI_RATE_LIMITED" && error.providerAttempts === 2,
  );
  assert.deepEqual(calls, ["gemini-3.8-flash", "gemini-3.8-flash"]);
  assert.deepEqual(attemptNumbers, [1, 2]);
});



test("gateway carries per-provider ceilings across generation and later repair calls", async () => {
  let geminiCalls = 0;
  let groqCalls = 0;
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      geminiCalls += 1;
      return fakeFetch({ choices: [{ message: { content: "Gemini should be skipped." } }] })();
    },
  }));
  registry.register(createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" },
    fetchImpl: async () => {
      groqCalls += 1;
      return fakeFetch({ choices: [{ message: { content: "Groq used after Gemini's operation cap." } }] })();
    },
  }));
  const gateway = createAIGateway(registry, { ...env, GROQ_API_KEY: "test-groq-secret" });
  const budget = {
    remainingProviderAttempts: 8,
    totalProviderAttempts: 4,
    maxProviderAttempts: 8,
    maxAttemptsPerProvider: 4,
    providerAttempts: { gemini: 4 },
    deadlineAt: Date.now() + 5_000,
  };
  const result = await gateway.generateText(
    { prompt: "Use the remaining provider." },
    { ...context, task: "summarization", attemptBudget: budget, deadlineAt: budget.deadlineAt },
  );
  assert.equal(result.provider, "groq");
  assert.equal(result.fallbackUsed, true);
  assert.equal(geminiCalls, 0);
  assert.equal(groqCalls, 1);
  assert.equal(budget.totalProviderAttempts, 5);
});

test("gateway does not exceed the operation-wide provider attempt cap", async () => {
  let providerCalls = 0;
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      providerCalls += 1;
      return fakeFetch({ choices: [{ message: { content: "Must not execute." } }] })();
    },
  }));
  const gateway = createAIGateway(registry, env);
  const budget = {
    remainingProviderAttempts: 8,
    totalProviderAttempts: 8,
    maxProviderAttempts: 8,
    maxAttemptsPerProvider: 4,
    providerAttempts: { gemini: 4 },
    deadlineAt: Date.now() + 5_000,
  };
  await assert.rejects(
    gateway.generateText(
      { prompt: "This exceeds the cap." },
      { ...context, task: "summarization", attemptBudget: budget, deadlineAt: budget.deadlineAt },
    ),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_ATTEMPT_LIMIT_REACHED",
  );
  assert.equal(providerCalls, 0);
});

test("gateway does not route around invalid requests or safety rejections", async () => {
  for (const failure of [
    { status: 400, payload: { error: { message: "bad request" } }, code: "AI_INVALID_REQUEST" },
    { status: 200, payload: { choices: [{ message: { content: "" }, finish_reason: "content_filter" }] }, code: "AI_SAFETY_REJECTED" },
    { status: 200, payload: { choices: [{ message: { content: "", refusal: "I cannot assist with that request." }, finish_reason: "stop" }] }, code: "AI_SAFETY_REJECTED" },
    { status: 200, payload: { choices: [{ message: { content: "" }, finish_reason: "PROHIBITED_CONTENT" }] }, code: "AI_SAFETY_REJECTED" },
  ]) {
    let groqCalls = 0;
    const registry = new AIProviderRegistry();
    registry.register(createGeminiProvider({ env, fetchImpl: fakeFetch(failure.payload, failure.status) }));
    registry.register(createGroqProvider({
      env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" },
      fetchImpl: async () => { groqCalls += 1; return fakeFetch({ choices: [{ message: { content: "should not run" } }] })(); },
    }));
    const gateway = createAIGateway(registry, { ...env, GROQ_API_KEY: "test-groq-secret" });
    await assert.rejects(
      gateway.generateText({ prompt: "No bypass." }, { ...context, task: "summarization" }),
      (error: unknown) => error instanceof AIProviderError && error.code === failure.code,
    );
    assert.equal(groqCalls, 0);
  }
});

test("Groq safety refusals remain terminal after failover from Gemini", async () => {
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => { throw new TypeError("fetch failed"); },
  }));
  registry.register(createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" },
    fetchImpl: fakeFetch({
      choices: [{
        message: {
          content: "",
          refusal: "I cannot assist with that request.",
        },
        finish_reason: "stop",
      }],
    }),
  }));
  const gateway = createAIGateway(registry, { ...env, GROQ_API_KEY: "test-groq-secret" });
  await assert.rejects(
    gateway.generateText(
      { prompt: "Do not bypass a provider refusal." },
      { ...context, task: "summarization" },
    ),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_SAFETY_REJECTED",
  );
});

test("gateway fails over from invalid provider credentials to the configured Groq provider", async () => {
  const attempts: Array<{ provider?: string; status: number; fallbackUsed: boolean }> = [];
  const groqEnv = { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" };
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: fakeFetch({ error: { message: "invalid key" } }, 401),
  }));
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: fakeFetch({
      choices: [{ message: { content: "Groq answered." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }),
  }));
  const gateway = createAIGateway(registry, { ...env, ...groqEnv });
  const budget = { remainingProviderAttempts: 8, totalProviderAttempts: 0, deadlineAt: Date.now() + 5_000 };
  const result = await gateway.generateText(
    { prompt: "Answer briefly." },
    {
      ...context,
      task: "summarization",
      attemptBudget: budget,
      deadlineAt: budget.deadlineAt,
      onProviderAttempt: (event) => attempts.push({
        provider: event.provider,
        status: event.status,
        fallbackUsed: event.fallbackUsed,
      }),
    },
  );

  assert.equal(result.output, "Groq answered.");
  assert.equal(result.provider, "groq");
  assert.equal(result.fallbackUsed, true);
  assert.equal(budget.totalProviderAttempts, 2);
  assert.deepEqual(attempts.map((event) => event.provider), ["gemini", "groq"]);
  assert.equal(attempts[1].fallbackUsed, true);

  const isolatedRegistry = new AIProviderRegistry();
  isolatedRegistry.register(createGeminiProvider({
    env,
    fetchImpl: fakeFetch({
      choices: [{ message: { content: "Fresh gateway is healthy." }, finish_reason: "stop" }],
    }),
  }));
  const isolatedGateway = createAIGateway(isolatedRegistry, env);
  const isolatedResult = await isolatedGateway.generateText(
    { prompt: "Check an independent gateway." },
    { ...context, task: "summarization" },
  );
  assert.equal(isolatedResult.provider, "gemini");
});

test("network failures switch providers immediately without retrying the unreachable host", async () => {
  let geminiCalls = 0;
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      geminiCalls += 1;
      throw new TypeError("fetch failed");
    },
  }));
  registry.register(createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" },
    fetchImpl: fakeFetch({ choices: [{ message: { content: "Recovered on Groq." }, finish_reason: "stop" }] }),
  }));
  const gateway = createAIGateway(registry, { ...env, GROQ_API_KEY: "test-groq-secret" });
  const budget = { remainingProviderAttempts: 5, totalProviderAttempts: 0, deadlineAt: Date.now() + 5_000 };
  const result = await gateway.generateText(
    { prompt: "Recover." },
    { ...context, task: "summarization", attemptBudget: budget, deadlineAt: budget.deadlineAt },
  );
  assert.equal(result.provider, "groq");
  assert.equal(result.output, "Recovered on Groq.");
  assert.equal(geminiCalls, 1);
  assert.equal(budget.totalProviderAttempts, 2);
});

test("deadline skips an unaffordable Retry-After wait and preserves time for Groq failover", async () => {
  let geminiCalls = 0;
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      geminiCalls += 1;
      return new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } }), {
        status: 429,
        headers: { "Retry-After": "3" },
      });
    },
  }));
  registry.register(createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" },
    fetchImpl: fakeFetch({
      choices: [{ message: { content: "Used remaining deadline for failover." }, finish_reason: "stop" }],
    }),
  }));
  const gateway = createAIGateway(registry, { ...env, GROQ_API_KEY: "test-groq-secret" });
  const deadlineAt = Date.now() + 1_500;
  const budget = {
    remainingProviderAttempts: 4,
    totalProviderAttempts: 0,
    deadlineAt,
  };
  const result = await gateway.generateText(
    { prompt: "Do not sleep through the request deadline." },
    {
      ...context,
      task: "summarization",
      deadlineAt,
      attemptBudget: budget,
    },
  );
  assert.equal(result.provider, "groq");
  assert.equal(result.output, "Used remaining deadline for failover.");
  assert.equal(geminiCalls, 1);
  assert.equal(budget.totalProviderAttempts, 2);
});

test("long Retry-After prevents same-provider model fallback and routes to Groq", async () => {
  let geminiCalls = 0;
  const providerEnv = {
    ...env,
    GEMINI_AI_MODEL: "gemini-3.8-flash",
    GEMINI_FALLBACK_MODEL: "gemini-3.5-flash",
  };
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env: providerEnv,
    fetchImpl: async () => {
      geminiCalls += 1;
      return new Response(JSON.stringify({ error: { status: "UNAVAILABLE" } }), {
        status: 503,
        headers: { "Retry-After": "60" },
      });
    },
  }));
  registry.register(createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" },
    fetchImpl: fakeFetch({ choices: [{ message: { content: "Switched providers." }, finish_reason: "stop" }] }),
  }));
  const gateway = createAIGateway(registry, {
    ...providerEnv,
    GROQ_API_KEY: "test-groq-secret",
  });
  const result = await gateway.generateText(
    { prompt: "Switch on a long cooldown." },
    { ...context, task: "summarization" },
  );
  assert.equal(result.provider, "groq");
  assert.equal(geminiCalls, 1);
});

test("dashboard components never call AI providers directly or contain server-side AI keys", () => {
  const root = join(process.cwd(), "app", "dashboard");
  const sourceFiles: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if ([".ts", ".tsx", ".js", ".jsx"].some((extension) => entry.name.endsWith(extension))) {
        sourceFiles.push(fullPath);
      }
    }
  };
  visit(root);
  const forbidden = [
    "generativelanguage.googleapis.com",
    "api.groq.com",
    "api.cloudflare.com/client/v4/accounts",
    "GEMINI_API_KEY",
    "GROQ_API_KEY",
    "CLOUDFLARE_API_TOKEN",
    "NEXT_PUBLIC_GEMINI_",
    "NEXT_PUBLIC_GROQ_",
    "NEXT_PUBLIC_CLOUDFLARE_",
  ];
  const violations = sourceFiles.filter((file) => {
    const source = readFileSync(file, "utf8");
    return forbidden.some((value) => source.includes(value));
  });
  assert.deepEqual(violations, []);
});


test("gateway retries provider timeouts within the shared deadline, then fails over to Groq", async () => {
  let geminiCalls = 0;
  let groqCalls = 0;
  const timeoutEnv = {
    NODE_ENV: "test",
    GEMINI_API_KEY: "test-gemini-secret",
    GEMINI_AI_MODEL: "gemini-3.8-flash",
    AI_CIRCUIT_FAILURE_THRESHOLD: "5",
  };
  const groqEnv = { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" };
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env: timeoutEnv,
    fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      geminiCalls += 1;
      const signal = init?.signal;
      const rejectAsTimeout = () => {
        const error = new Error("simulated provider timeout");
        error.name = "AbortError";
        reject(error);
      };
      if (!signal) {
        reject(new Error("Expected the gateway to pass an abort signal."));
        return;
      }
      if (signal.aborted) {
        rejectAsTimeout();
        return;
      }
      signal.addEventListener("abort", rejectAsTimeout, { once: true });
    }),
  }));
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: async () => {
      groqCalls += 1;
      return fakeFetch({
        choices: [{ message: { content: "Recovered after Gemini timed out." }, finish_reason: "stop" }],
      })();
    },
  }));

  const gateway = createAIGateway(registry, { ...timeoutEnv, ...groqEnv });
  const deadlineAt = Date.now() + 5_000;
  const budget: import("../lib/ai/types").AIRequestBudget = { remainingProviderAttempts: 8, totalProviderAttempts: 0, deadlineAt };
  const result = await gateway.generateText(
    { prompt: "Recover within the operation deadline." },
    {
      ...context,
      task: "summarization",
      timeoutMs: 25,
      deadlineAt,
      attemptBudget: budget,
    },
  );

  assert.equal(result.provider, "groq");
  assert.equal(result.output, "Recovered after Gemini timed out.");
  assert.equal(result.fallbackUsed, true);
  assert.equal(geminiCalls, 4, "three primary attempts plus one bounded same-provider model fallback");
  assert.equal(groqCalls, 1);
  assert.equal(budget.totalProviderAttempts, 5);
  assert.equal(budget.providerAttempts?.gemini, 4);
});

test("provider authentication cooldown excludes Gemini until expiry, then allows recovery", async () => {
  let geminiCalls = 0;
  let groqCalls = 0;
  let rejectGeminiAuth = true;
  const originalNow = Date.now;
  let fakeNow = originalNow();
  Date.now = () => fakeNow;
  try {
    const groqEnv = { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" };
    const registry = new AIProviderRegistry();
    registry.register(createGeminiProvider({
      env,
      fetchImpl: async () => {
        geminiCalls += 1;
        if (rejectGeminiAuth) {
          return fakeFetch({ error: { message: "invalid key" } }, 401)();
        }
        return fakeFetch({
          choices: [{ message: { content: "Gemini recovered after cooldown." }, finish_reason: "stop" }],
        })();
      },
    }));
    registry.register(createGroqProvider({
      env: groqEnv,
      fetchImpl: async () => {
        groqCalls += 1;
        return fakeFetch({
          choices: [{ message: { content: "Groq handled the cooldown window." }, finish_reason: "stop" }],
        })();
      },
    }));
    const gateway = createAIGateway(registry, { ...env, ...groqEnv });

    const first = await gateway.generateText(
      { prompt: "Fail over after invalid credentials." },
      { ...context, task: "summarization" },
    );
    assert.equal(first.provider, "groq");

    const duringCooldown = await gateway.generateText(
      { prompt: "Do not call the unhealthy provider again." },
      { ...context, task: "summarization" },
    );
    assert.equal(duringCooldown.provider, "groq");
    assert.equal(geminiCalls, 1);
    assert.equal(groqCalls, 2);

    fakeNow += 5 * 60_000 + 1;
    rejectGeminiAuth = false;
    const recovered = await gateway.generateText(
      { prompt: "Try Gemini after the cooldown expires." },
      { ...context, task: "summarization" },
    );
    assert.equal(recovered.provider, "gemini");
    assert.equal(recovered.output, "Gemini recovered after cooldown.");
    assert.equal(geminiCalls, 2);
  } finally {
    Date.now = originalNow;
  }
});

test("malformed Gemini tool output fails over to Groq without repeating the invalid output", async () => {
  let geminiCalls = 0;
  let groqCalls = 0;
  const groqEnv = { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" };
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      geminiCalls += 1;
      return fakeFetch({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "bad-call",
              type: "function",
              function: { name: "workflow.list", arguments: "{" },
            }],
          },
          finish_reason: "tool_calls",
        }],
      })();
    },
  }));
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: async () => {
      groqCalls += 1;
      return fakeFetch({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: "good-call",
              type: "function",
              function: { name: "workflow.list", arguments: '{"limit":3}' },
            }],
          },
          finish_reason: "tool_calls",
        }],
      })();
    },
  }));
  const gateway = createAIGateway(registry, { ...env, ...groqEnv });
  const result = await gateway.generateWithTools(
    {
      prompt: "List workflows.",
      tools: [{ name: "workflow.list", description: "List workflows", parameters: { type: "object" } }],
    },
    { ...context, task: "agent_tool_calling" },
  );

  assert.equal(result.provider, "groq");
  assert.equal(result.fallbackUsed, true);
  assert.equal(result.output.toolCalls[0].name, "workflow.list");
  assert.deepEqual(result.output.toolCalls[0].arguments, { limit: 3 });
  assert.equal(geminiCalls, 1);
  assert.equal(groqCalls, 1);
});

test("provider retries and schema repair share one operation budget and one post-validation credit charge", () => {
  const route = readFileSync(join(process.cwd(), "app/api/ai/generate-workflow/route.ts"), "utf8");
  const usageModule = readFileSync(join(process.cwd(), "lib/ai/usage.ts"), "utf8");
  const budget = route.indexOf("const aiAttemptBudget = {");
  const gateway = route.indexOf("const gatewayGenerateStructured = async");
  const generation = route.indexOf("await generateWorkflow(");
  const repair = route.indexOf("await repairRegistryStepInputs(");
  const validation = route.indexOf("validateRegisteredSteps(rebuilt)");
  const metering = route.indexOf('supabase.rpc("consume_ai_generation_usage"');
  assert.ok(budget >= 0 && gateway > budget);
  assert.ok(generation > gateway && repair > generation);
  assert.ok(validation > repair && metering > validation);
  assert.equal((route.match(/consume_ai_generation_usage/g) || []).length, 1);
  assert.match(route.slice(budget, gateway), /remainingProviderAttempts: 8/);
  assert.match(route.slice(gateway, generation), /attemptBudget: aiAttemptBudget/);
  assert.match(route.slice(gateway, generation), /providerUsage\.totalTokens \+= result\.usage\.totalTokens/);
  assert.match(route.slice(metering, metering + 500), /p_operation_id: operationId/);
  assert.match(route.slice(metering, metering + 500), /p_provider_usage: Array\.from\(providerUsageByModel\.values\(\)\)/);
  assert.match(route, /Idempotency-Key/);
  assert.match(route, /supabase\.rpc\("reserve_ai_generation_usage"/);
  const handlerCatch = route.indexOf("} catch (error)", generation);
  assert.ok(handlerCatch > metering, "provider failures are handled by the route boundary after the single charge site");
  assert.match(route.slice(handlerCatch), /AI_PROVIDER_OVERLOADED/);
  assert.match(route.slice(handlerCatch), /No Rexnora AI credit was charged/);
  assert.match(route.slice(metering), /no customer AI credit was charged/i);
  assert.match(route.slice(metering), /AI_USAGE_SETTLEMENT_UNKNOWN/);
  assert.doesNotMatch(usageModule, /consume_ai_generation_usage/);
  assert.match(usageModule, /Provider token\/cost telemetry only/);
});


test("gateway fails over from malformed Gemini structured JSON to validated Groq output", async () => {
  let geminiCalls = 0;
  let groqCalls = 0;
  const groqEnv = { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret" };
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      geminiCalls += 1;
      return fakeFetch({
        choices: [{ message: { content: '{"registrySteps":' }, finish_reason: "stop" }],
      })();
    },
  }));
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: async () => {
      groqCalls += 1;
      return fakeFetch({
        choices: [{ message: { content: '{"registrySteps":[{"id":"start"}],"edges":[]}', refusal: null }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 },
      })();
    },
  }));
  const gateway = createAIGateway(registry, { ...env, ...groqEnv });
  const result = await gateway.generateStructured(
    { prompt: "Return a valid workflow plan.", validate: (value: unknown) => {
        assert.deepEqual(value, { registrySteps: [{ id: "start" }], edges: [] });
        return value;
      } },
    { ...context, task: "workflow_generation" },
  );

  assert.equal(result.provider, "groq");
  assert.equal(result.fallbackUsed, true);
  assert.deepEqual(result.output, { registrySteps: [{ id: "start" }], edges: [] });
  assert.deepEqual(result.usage, { inputTokens: 4, outputTokens: 5, totalTokens: 9 });
  assert.equal(geminiCalls, 1);
  assert.equal(groqCalls, 1);
});



test("workspace-scoped in-memory circuits do not cross-contaminate BYOK credentials", async () => {
  const store = new InMemoryCircuitBreakerStore();
  const policy = { ...DEFAULT_CIRCUIT_POLICY, failureThreshold: 1 };
  await store.record("cloudflare", {
    success: false, statusCode: 429, retryAfterMs: 60_000, probe: false, policy,
  }, "11111111-1111-4111-8111-111111111111");

  const affectedWorkspace = await store.acquire(
    "cloudflare", policy, "11111111-1111-4111-8111-111111111111",
  );
  const otherWorkspace = await store.acquire(
    "cloudflare", policy, "22222222-2222-4222-8222-222222222222",
  );
  const platform = await store.acquire("cloudflare", policy, "platform");

  assert.equal(affectedWorkspace.allowed, false);
  assert.equal(affectedWorkspace.state, "open");
  assert.equal(otherWorkspace.allowed, true);
  assert.equal(otherWorkspace.state, "closed");
  assert.equal(platform.allowed, true);
  assert.equal(platform.state, "closed");
});

test("provider 2xx output-quality failures do not poison the infrastructure circuit", async () => {
  const store = new InMemoryCircuitBreakerStore();
  const policy = { ...DEFAULT_CIRCUIT_POLICY, failureThreshold: 1 };
  const storeFailure = await store.record("groq", {
    success: true, statusCode: 200, probe: false, policy,
  }, "platform");
  assert.equal(storeFailure.state, "closed");
  assert.equal(storeFailure.consecutiveFailures, 0);
});


test("HTTP 200 malformed structured output does not open the provider availability circuit", async () => {
  const store = new InMemoryCircuitBreakerStore();
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: fakeFetch({
      choices: [{ message: { content: "not-json" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    }),
  }));
  const gateway = createAIGateway(registry, env, store);
  await assert.rejects(
    gateway.generateStructured({ prompt: "Return JSON." }, { ...context, task: "workflow_generation" }),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_INVALID_JSON",
  );
  const admission = await store.acquire("gemini", DEFAULT_CIRCUIT_POLICY);
  assert.equal(admission.allowed, true);
  assert.equal(admission.state, "closed");
  assert.equal(admission.consecutiveFailures, 0);
});


test("Cloudflare gets one bounded 12-second attempt and leaves deadline for qualified failover", async () => {
  let cloudflareCalls = 0;
  let cloudflareTimeoutMs: number | undefined;
  let groqCalls = 0;
  const registry = new AIProviderRegistry();
  const cloudflare = createCloudflareProvider({
    env: { NODE_ENV: "test", CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "test", CLOUDFLARE_AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
    fetchImpl: async () => {
      cloudflareCalls += 1;
      throw new Error("ECONNRESET");
    },
  });
  const groq = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: fakeFetch({ choices: [{ message: { content: '{"registrySteps":[{"id":"start","nodeId":"manual","operationId":"start","kind":"trigger","input":{}}],"edges":[]}' }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 } }),
  });
  const wrappedGroq = {
    ...groq,
    async generateStructured<T>(
      input: import("../lib/ai/types").AIStructuredRequest<T>,
      ctx: import("../lib/ai/types").AIRequestContext,
    ): Promise<import("../lib/ai/types").AIResult<T>> {
      groqCalls += 1;
      return groq.generateStructured<T>(input, ctx);
    },
  };
  registry.register({
    ...cloudflare,
    async generateStructured<T>(
      input: import("../lib/ai/types").AIStructuredRequest<T>,
      ctx: import("../lib/ai/types").AIRequestContext,
    ): Promise<import("../lib/ai/types").AIResult<T>> {
      cloudflareTimeoutMs = ctx.timeoutMs;
      return cloudflare.generateStructured<T>(input, ctx);
    },
  });
  registry.register(wrappedGroq);
  const rows = qualifiedProviderRows([
    { provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
    { provider: "groq", model: "openai/gpt-oss-120b" },
  ]);
  const gateway = createAIGateway(registry, {
    NODE_ENV: "test", AI_PRIMARY_PROVIDER: "cloudflare", AI_FAILOVER_ORDER: "groq",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "test",
    GROQ_API_KEY: "test", AI_CIRCUIT_FAILURE_THRESHOLD: "5",
  }, new InMemoryCircuitBreakerStore(), providerQualityStore(rows));
  const started = Date.now();
  const result = await gateway.generateStructured(
    { systemPrompt: "Return JSON.", prompt: "Start manually.", maxOutputTokens: 100 },
    { ...context, timeoutMs: 20_000, stage: "business_outcome", attemptBudget: { remainingProviderAttempts: 4, totalProviderAttempts: 0, deadlineAt: Date.now() + 20_000 } },
  );
  assert.equal(cloudflareCalls, 1);
  assert.equal(cloudflareTimeoutMs, 12_000);
  assert.equal(groqCalls, 1);
  assert.equal(result.provider, "groq");
  assert.ok(Date.now() - started < 15_000);
});

test("rolling circuit failure rate opens only the affected provider and a successful probe restores it", async () => {
  const store = new InMemoryCircuitBreakerStore();
  const policy = {
    ...DEFAULT_CIRCUIT_POLICY,
    failureThreshold: 10,
    failureRateThreshold: 0.5,
    minimumRequests: 4,
    baseCooldownMs: 1_000,
    maxCooldownMs: 10_000,
  };

  await store.record("gemini", { success: false, statusCode: 503, probe: false, policy });
  await store.record("gemini", { success: true, probe: false, policy });
  await store.record("gemini", { success: false, statusCode: 502, probe: false, policy });
  const opened = await store.record("gemini", { success: false, statusCode: 504, probe: false, policy });
  assert.equal(opened.state, "open");
  assert.equal(opened.recentAttempts, 4);
  assert.equal(opened.recentFailures, 3);
  assert.equal(opened.recentFailureRate, 0.75);

  const groq = await store.acquire("groq", policy);
  assert.equal(groq.allowed, true);
  assert.equal(groq.state, "closed");

  const blocked = await store.acquire("gemini", policy);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.state, "open");

  const originalNow = Date.now;
  const fakeNow = originalNow() + 2_000;
  Date.now = () => fakeNow;
  try {
    const probe = await store.acquire("gemini", policy);
    assert.equal(probe.allowed, true);
    assert.equal(probe.probe, true);
    assert.equal(probe.state, "half_open");

    const competingProbe = await store.acquire("gemini", policy);
    assert.equal(competingProbe.allowed, false);

    const recovered = await store.record("gemini", { success: true, probe: true, policy });
    assert.equal(recovered.state, "closed");
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.recentFailureRate, 0);
    assert.equal((await store.acquire("gemini", policy)).allowed, true);
  } finally {
    Date.now = originalNow;
  }
});

test("gateway fails closed rather than calling a provider when shared circuit storage is unavailable", async () => {
  let providerCalls = 0;
  const registry = new AIProviderRegistry();
  registry.register(createGeminiProvider({
    env,
    fetchImpl: async () => {
      providerCalls += 1;
      return fakeFetch({ choices: [{ message: { content: "must not run" } }] })();
    },
  }));
  const unavailableStore = {
    acquire: async () => { throw new Error("shared state unavailable"); },
    record: async () => { throw new Error("shared state unavailable"); },
  };
  const gateway = createAIGateway(registry, env, unavailableStore);
  await assert.rejects(
    gateway.generateText({ prompt: "Do not bypass shared health state." }, { ...context, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
  );
  assert.equal(providerCalls, 0);
});

test("workspace fallback policy keeps only its selected primary when automatic fallback is disabled", () => {
  const primaryEnv = {
    NODE_ENV: "test",
    GEMINI_API_KEY: "test-gemini-secret",
    GROQ_API_KEY: "test-groq-secret",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
    AI_PRIMARY_PROVIDER: "gemini",
    AI_FAILOVER_ORDER: "groq,cloudflare",
    AI_AUTO_FALLBACK_ENABLED: "false",
  };
  const registry = createDefaultAIProviderRegistry(primaryEnv);
  const routes = routeAIRequests("workflow_generation", registry, primaryEnv);
  assert.deepEqual(routes.map((route) => route.provider.id), ["gemini"]);
  assert.deepEqual(routes[0].fallbackModels, []);

  const groqEnv = { ...primaryEnv, AI_PRIMARY_PROVIDER: "groq", AI_FAILOVER_ORDER: "gemini,cloudflare" };
  const groqRoutes = routeAIRequests("workflow_generation", createDefaultAIProviderRegistry(groqEnv), groqEnv);
  assert.deepEqual(groqRoutes.map((route) => route.provider.id), ["groq"]);
  assert.deepEqual(groqRoutes[0].fallbackModels, []);
});

test("workspace primary selection and fallback ordering are respected when fallback is enabled", () => {
  const primaryEnv = {
    NODE_ENV: "test",
    GEMINI_API_KEY: "test-gemini-secret",
    GROQ_API_KEY: "test-groq-secret",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
    AI_PRIMARY_PROVIDER: "cloudflare",
    AI_FAILOVER_ORDER: "groq,gemini",
    AI_AUTO_FALLBACK_ENABLED: "true",
  };
  const registry = createDefaultAIProviderRegistry(primaryEnv);
  const routes = routeAIRequests("workflow_generation", registry, primaryEnv);
  assert.deepEqual(routes.map((route) => route.provider.id), ["cloudflare", "groq", "gemini"]);
});



test("Groq GPT-OSS structured output uses prompt-constrained JSON and strict local validation", async () => {
  let sent: Record<string, unknown> | undefined;
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async (_url, init) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return fakeFetch({
        choices: [{ message: { content: '{"registrySteps":[{"id":"start","nodeId":"manual","operationId":"start","kind":"trigger","input":{}}],"edges":[]}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })();
    },
  });
  const result = await provider.generateStructured({
    systemPrompt: "Return a registry workflow plan.",
    prompt: "Start manually.",
    maxOutputTokens: 300,
    validate: (value) => {
      assert.equal(typeof value, "object");
      return value;
    },
  }, context);
  assert.equal(sent?.temperature, 0.6);
  assert.deepEqual(sent?.response_format, { type: "json_object" });
  assert.equal(sent?.include_reasoning, false);
  assert.equal(sent?.reasoning_effort, "medium");
  assert.equal(sent?.reasoning_format, undefined);
  const messages = sent?.messages as Array<{ role: string; content: string }>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "user");
  assert.match(messages[0].content, /Return a registry workflow plan/);
  assert.match(messages[0].content, /Start manually/);
  assert.match(messages[0].content, /exactly one valid JSON object/i);
  assert.equal(result.output && typeof result.output, "object");
});

test("provider error classifier preserves exact normalized reasoning-format requirements", async () => {
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => new Response(JSON.stringify({
      error: {
        message: "reasoning_format must be hidden or parsed when response_format is json_object.",
        type: "invalid_request_error",
        param: "reasoning_format",
      },
    }), { status: 400, headers: { "x-request-id": "groq-response-format-400" } }),
  });
  await assert.rejects(
    provider.generateStructured({ systemPrompt: "Return JSON.", prompt: "Create a plan." }, context),
    (error: unknown) => error instanceof AIProviderError &&
      error.code === "AI_INVALID_REQUEST" &&
      error.providerParam === "reasoning_format" &&
      error.providerMessageCode === "unsupported_reasoning_format" &&
      error.providerMessageCategory === "unsupported_parameter" &&
      error.providerRequestId === "groq-response-format-400",
  );
});

test("Groq GPT-OSS structured output failures expose invalid schema reason separately from request fields", async () => {
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => new Response(JSON.stringify({
      error: { message: "Invalid JSON schema: all object fields must be listed in required." , type: "invalid_request_error" },
    }), { status: 400 }),
  });
  await assert.rejects(
    provider.generateStructured({ systemPrompt: "Return JSON.", prompt: "Create a plan." }, context),
    (error: unknown) => error instanceof AIProviderError &&
      error.providerMessageCode === "invalid_json_schema" &&
      error.providerMessageCategory === "structured_output_rejected",
  );
});

test("Groq HTTP 413 is classified as a payload-size error, not invalid configuration", async () => {
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => new Response(JSON.stringify({
      error: { message: "request body too large" },
    }), { status: 413, headers: { "x-request-id": "groq-too-large-1" } }),
  });
  await assert.rejects(
    provider.generateStructured({ systemPrompt: "x", prompt: "y" }, context),
    (error: unknown) => error instanceof AIProviderError &&
      error.code === "AI_REQUEST_TOO_LARGE" &&
      error.providerStatus === 413 &&
      error.providerRequestId === "groq-too-large-1",
  );
});

function qualifiedProviderRows(
  entries: Array<{ provider: AIModelQualification["provider"]; model: string }>,
): AIModelQualification[] {
  const metrics = {
    schemaValidRate: 1,
    workflowGraphCorrectness: 1,
    toolCallAccuracy: null,
    taskAccuracy: .99,
    p95LatencyMs: 900,
    costPerSuccessfulOperationUsd: .001,
    recoveryRate: 1,
    successfulOperations: 20,
  } as AIModelQualification["metrics"];
  return entries.map(({ provider, model }) => ({
    provider,
    model,
    task: "workflow_generation",
    benchmarkVersion: AI_QUALITY_BENCHMARK_VERSION,
    datasetSha256: getAIQualityDatasetSha256("workflow_generation"),
    sampleCount: 20,
    recoverySampleCount: 4,
    metrics,
    thresholds: AI_QUALITY_THRESHOLDS.workflow_generation,
    eligible: true,
    evaluatedAt: new Date().toISOString(),
  }));
}

function providerQualityStore(rows: AIModelQualification[]): AIModelQualityStore {
  return {
    listEligibleModels: async () => rows,
    recordEvaluation: async () => ({ eligible: true, reasons: [] }),
  };
}

test("413 falls back only to a qualified alternate model whose known context can fit the request", async () => {
  let groqCalls = 0;
  let cloudflareCalls = 0;
  const groqEnv = {
    NODE_ENV: "test",
    GROQ_API_KEY: "test-groq-secret",
    GROQ_AI_MODEL: "openai/gpt-oss-120b",
  };
  const cloudflareEnv = {
    NODE_ENV: "test",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
    CLOUDFLARE_AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  };
  const registry = new AIProviderRegistry();
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: async () => {
      groqCalls += 1;
      return new Response(JSON.stringify({ error: { message: "request body too large" } }), { status: 413 });
    },
  }));
  registry.register(createCloudflareProvider({
    env: cloudflareEnv,
    fetchImpl: async () => {
      cloudflareCalls += 1;
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"registrySteps":[{"id":"start"}],"edges":[]}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200 });
    },
  }));
  const rows = qualifiedProviderRows([
    { provider: "groq", model: "openai/gpt-oss-120b" },
    { provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  ]);
  const gateway = createAIGateway(
    registry,
    {
      NODE_ENV: "test",
      AI_PRIMARY_PROVIDER: "groq",
      AI_FAILOVER_ORDER: "cloudflare",
      GROQ_API_KEY: groqEnv.GROQ_API_KEY,
      GROQ_AI_MODEL: groqEnv.GROQ_AI_MODEL,
      CLOUDFLARE_ACCOUNT_ID: cloudflareEnv.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: cloudflareEnv.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_AI_MODEL: cloudflareEnv.CLOUDFLARE_AI_MODEL,
      AI_CIRCUIT_FAILURE_THRESHOLD: "5",
    },
    new InMemoryCircuitBreakerStore(),
    providerQualityStore(rows),
  );
  const result = await gateway.generateStructured(
    { systemPrompt: "Plan a safe workflow using the registered operation catalog.", prompt: "Start manually.", maxOutputTokens: 100 },
    { ...context, stage: "business_outcome", attemptBudget: { remainingProviderAttempts: 4, totalProviderAttempts: 0, deadlineAt: Date.now() + 10_000 } },
  );
  assert.equal(groqCalls, 1);
  assert.equal(cloudflareCalls, 1);
  assert.equal(result.provider, "cloudflare");
  assert.equal(result.fallbackUsed, true);
});

test("413 does not fan out when the alternate model's known context cannot fit the request", async () => {
  let groqCalls = 0;
  let cloudflareCalls = 0;
  // This request fits Groq's conservative context budget but not Cloudflare's;
  // the simulated upstream 413 must not fan out to the undersized alternate.
  const groqEnv = {
    NODE_ENV: "test",
    GROQ_API_KEY: "test-groq-secret",
    GROQ_AI_MODEL: "openai/gpt-oss-120b",
  };
  const cloudflareEnv = {
    NODE_ENV: "test",
    CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
    CLOUDFLARE_AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  };
  const registry = new AIProviderRegistry();
  registry.register(createGroqProvider({
    env: groqEnv,
    fetchImpl: async () => {
      groqCalls += 1;
      return new Response(JSON.stringify({ error: { message: "request body too large" } }), { status: 413 });
    },
  }));
  registry.register(createCloudflareProvider({
    env: cloudflareEnv,
    fetchImpl: async () => {
      cloudflareCalls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"unexpected":true}' } }] }), { status: 200 });
    },
  }));
  const rows = qualifiedProviderRows([
    { provider: "groq", model: "openai/gpt-oss-120b" },
    { provider: "cloudflare", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  ]);
  const gateway = createAIGateway(
    registry,
    {
      NODE_ENV: "test",
      AI_PRIMARY_PROVIDER: "groq",
      AI_FAILOVER_ORDER: "cloudflare",
      GROQ_API_KEY: groqEnv.GROQ_API_KEY,
      GROQ_AI_MODEL: groqEnv.GROQ_AI_MODEL,
      CLOUDFLARE_ACCOUNT_ID: cloudflareEnv.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: cloudflareEnv.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_AI_MODEL: cloudflareEnv.CLOUDFLARE_AI_MODEL,
      AI_CIRCUIT_FAILURE_THRESHOLD: "5",
    },
    new InMemoryCircuitBreakerStore(),
    providerQualityStore(rows),
  );
  await assert.rejects(
    gateway.generateStructured(
      { systemPrompt: "x".repeat(60_000), prompt: "Start manually.", maxOutputTokens: 2_200 },
      { ...context, attemptBudget: { remainingProviderAttempts: 4, totalProviderAttempts: 0, deadlineAt: Date.now() + 10_000 } },
    ),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_REQUEST_TOO_LARGE",
  );
  assert.equal(groqCalls, 1);
  assert.equal(cloudflareCalls, 0);
});

test("provider measures the exact serialized body and blocks over-budget requests before network dispatch", async () => {
  let networkCalls = 0;
  let attempt: import("../lib/ai/types").AIProviderAttempt | undefined;
  const model = "openai/gpt-oss-120b";
  const systemPrompt = "Keep the complete workflow capability index.";
  const prompt = "x".repeat(400_000);
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: model },
    fetchImpl: async () => {
      networkCalls += 1;
      return fakeFetch({ choices: [{ message: { content: "{}" } }] })();
    },
  });
  await assert.rejects(
    provider.generateStructured(
      { systemPrompt, prompt, maxOutputTokens: 2_200 },
      { ...context, stage: "business_outcome", onProviderAttempt: (event) => { attempt = event; } },
    ),
    (error: unknown) => error instanceof AIProviderError &&
      error.code === "AI_REQUEST_TOO_LARGE" && error.providerStatus === 413,
  );
  const exactBody = JSON.stringify({
    model,
    temperature: 0.6,
    max_completion_tokens: 2_200,
    response_format: { type: "json_object" },
    include_reasoning: false,
    reasoning_effort: "medium",
    messages: [{
      role: "user",
      content: systemPrompt + "\n\nReturn exactly one valid JSON object. Do not include markdown fences, reasoning text, or commentary outside the JSON object.\n\n" + prompt,
    }],
  });
  const exactBudget = measureSerializedAIRequest("groq", model, exactBody, 2_200);
  assert.equal(networkCalls, 0);
  assert.equal(attempt?.stage, "business_outcome");
  assert.equal(attempt?.requestBytes, new TextEncoder().encode(exactBody).length);
  assert.equal(attempt?.requestBytes, exactBudget.requestBytes);
  assert.ok((attempt?.estimatedInputTokens ?? 0) > (attempt?.maxSafeInputTokens ?? Number.POSITIVE_INFINITY));
  assert.equal(attempt?.errorCode, "AI_REQUEST_TOO_LARGE");
});

test("provider success telemetry includes exact request size, token estimate and stage", async () => {
  let attempt: import("../lib/ai/types").AIProviderAttempt | undefined;
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async (_url, init) => {
      const body = String(init?.body);
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }), { status: 200, headers: { "Content-Type": "application/json", "content-length": String(new TextEncoder().encode(body).length) } });
    },
  });
  await provider.generateStructured(
    { systemPrompt: "A compact prompt.", prompt: "Business outcome.", maxOutputTokens: 100 },
    { ...context, stage: "business_outcome", onProviderAttempt: (event) => { attempt = event; } },
  );
  assert.equal(attempt?.stage, "business_outcome");
  assert.ok((attempt?.requestBytes ?? 0) > 0);
  assert.ok((attempt?.estimatedInputTokens ?? 0) > 0);
  assert.equal(attempt?.contextWindowTokens, 131_072);
  assert.ok((attempt?.maxSafeInputTokens ?? 0) < 131_072);
});

test("Groq GPT-OSS keeps JSON Object Mode and omits unsupported reasoning_format", async () => {
  let requestBody: Record<string, unknown> | undefined;
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"registrySteps":[],"edges":[]}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const result = await provider.generateStructured({ prompt: "Return JSON." }, context);
  assert.deepEqual(result.output, { registrySteps: [], edges: [] });
  assert.deepEqual(requestBody?.response_format, { type: "json_object" });
  assert.equal(requestBody?.include_reasoning, false);
  assert.equal(requestBody?.reasoning_effort, "medium");
  assert.equal(requestBody?.reasoning_format, undefined);
  assert.equal(requestBody?.temperature, 0.6);
  assert.equal(requestBody?.max_completion_tokens, 4096);
  const messages = requestBody?.messages as Array<{ role: string; content: string }>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, "user");
  assert.match(messages[0].content, /Return exactly one valid JSON object/);
});

test("Groq retries one immediately retryable 429 once and then recovers", async () => {
  let calls = 0;
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }), {
        status: 429, headers: { "Retry-After": "0", "Content-Type": "application/json" },
      });
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const registry = new AIProviderRegistry();
  registry.register(provider);
  const gateway = createAIGateway(registry, {
    NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b",
    AI_PRIMARY_PROVIDER: "groq", AI_FAILOVER_ORDER: "",
  }, new InMemoryCircuitBreakerStore());
  const deadlineAt = Date.now() + 5_000;
  const result = await gateway.generateStructured({ prompt: "Return JSON.", maxOutputTokens: 100 }, {
    ...context,
    attemptBudget: { remainingProviderAttempts: 3, totalProviderAttempts: 0, maxProviderAttempts: 3, maxAttemptsPerProvider: 2, deadlineAt },
    deadlineAt,
  });
  assert.deepEqual(result.output, { ok: true });
  assert.equal(calls, 2);
});

test("Groq does not sleep through a long Retry-After or issue repeated 429 requests", async () => {
  let calls = 0;
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }), {
        status: 429, headers: { "Retry-After": "5", "Content-Type": "application/json" },
      });
    },
  });
  const registry = new AIProviderRegistry();
  registry.register(provider);
  const gateway = createAIGateway(registry, {
    NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b",
    AI_PRIMARY_PROVIDER: "groq", AI_FAILOVER_ORDER: "",
  }, new InMemoryCircuitBreakerStore());
  const deadlineAt = Date.now() + 5_000;
  await assert.rejects(gateway.generateText({ prompt: "Test." }, {
    ...context,
    attemptBudget: { remainingProviderAttempts: 3, totalProviderAttempts: 0, maxProviderAttempts: 3, maxAttemptsPerProvider: 2, deadlineAt },
    deadlineAt,
  }), (error: unknown) => error instanceof AIProviderError && error.code === "AI_RATE_LIMITED");
  assert.equal(calls, 1);
});

test("Cloudflare rejects an oversized business-outcome prompt before network I/O", async () => {
  let calls = 0;
  const diagnostics: Array<{ status?: number; errorCode?: string }> = [];
  const provider = createCloudflareProvider({
    env: {
      NODE_ENV: "test",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
      CLOUDFLARE_AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    },
    fetchImpl: async () => {
      calls += 1;
      return fakeFetch({ choices: [{ message: { content: '{"ok":true}' } }] })();
    },
  });
  await assert.rejects(provider.generateStructured({
    systemPrompt: "x".repeat(100_000), prompt: "Create the workflow.", maxOutputTokens: 1_000,
  }, {
    ...context,
    onProviderAttempt: (attempt) => diagnostics.push({ status: attempt.status, errorCode: attempt.errorCode }),
  }), (error: unknown) => error instanceof AIProviderError && error.code === "AI_REQUEST_TOO_LARGE");
  assert.equal(calls, 0);
  assert.deepEqual(diagnostics, [{ status: 413, errorCode: "AI_REQUEST_TOO_LARGE" }]);
});

test("Cloudflare HTTP 413 is not retried against the same oversized request", async () => {
  let calls = 0;
  const cloudflareEnv = {
    NODE_ENV: "test",
    CLOUDFLARE_ACCOUNT_ID: "c".repeat(32),
    CLOUDFLARE_API_TOKEN: "test-cloudflare-token",
    CLOUDFLARE_AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  };
  const registry = new AIProviderRegistry();
  registry.register(createCloudflareProvider({
    env: cloudflareEnv,
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
        status: 413, headers: { "Content-Type": "application/json" },
      });
    },
  }));
  const gateway = createAIGateway(registry, {
    ...cloudflareEnv,
    AI_PRIMARY_PROVIDER: "cloudflare",
    AI_FAILOVER_ORDER: "",
    AI_AUTO_FALLBACK_ENABLED: "false",
  }, new InMemoryCircuitBreakerStore());
  const deadlineAt = Date.now() + 5_000;
  await assert.rejects(
    gateway.generateStructured(
      { systemPrompt: "Compact business outcome planner.", prompt: "Create a safe two-step plan.", maxOutputTokens: 100 },
      {
        ...context,
        stage: "business_outcome",
        attemptBudget: {
          remainingProviderAttempts: 3, totalProviderAttempts: 0,
          maxProviderAttempts: 3, maxAttemptsPerProvider: 3, deadlineAt,
        },
        deadlineAt,
      },
    ),
    (error: unknown) => error instanceof AIProviderError && error.code === "AI_REQUEST_TOO_LARGE",
  );
  assert.equal(calls, 1);
});


test("qualification scheduler applies provider-specific pacing independently from context budgets", () => {
  const groq = getQualificationSchedule("groq", [], [], {});
  const cloudflare = getQualificationSchedule("cloudflare", [], [], {});
  const gemini = getQualificationSchedule("gemini", [], [], {});

  assert.equal(groq.minimumIntervalMs, 2_500);
  assert.equal(groq.delayMs, 2_500);
  assert.equal(cloudflare.minimumIntervalMs, 1_000);
  assert.equal(cloudflare.delayMs, 1_000);
  assert.equal(gemini.minimumIntervalMs, 500);
  assert.equal(gemini.delayMs, 500);
});

test("qualification scheduler honors Retry-After even when it exceeds normal inline retry budgets", () => {
  const schedule = getQualificationSchedule("groq", [
    { status: 429, errorCode: "AI_RATE_LIMITED", retryAfterMs: 75_000 },
  ], [], {});

  assert.equal(schedule.retryAfterMs, 75_000);
  assert.equal(schedule.rateLimitStreak, 1);
  assert.equal(schedule.delayMs, 75_000);
});

test("qualification scheduler exponentially backs off repeated 429s and caps the wait", () => {
  const twoRateLimits = getQualificationSchedule("groq", [
    { status: 429, errorCode: "AI_RATE_LIMITED" },
    { status: 429, errorCode: "AI_RATE_LIMITED" },
  ], [], {});
  assert.equal(twoRateLimits.rateLimitStreak, 2);
  assert.equal(twoRateLimits.delayMs, 60_000);

  const repeated = getQualificationSchedule("groq", Array.from({ length: 8 }, () => ({
    status: 429, errorCode: "AI_RATE_LIMITED",
  })), [], {});
  assert.equal(repeated.delayMs, 120_000);
});

test("qualification scheduler resets a 429 streak after a different provider failure", () => {
  const schedule = getQualificationSchedule("groq", [
    { status: 429, errorCode: "AI_RATE_LIMITED" },
    { status: 200, errorCode: "AI_UNSAFE_WORKFLOW" },
    { status: 429, errorCode: "AI_RATE_LIMITED" },
  ], [], {});
  assert.equal(schedule.rateLimitStreak, 1);
  assert.equal(schedule.delayMs, 30_000);
});

test("qualification scheduler accepts bounded provider-specific interval and 429 backoff overrides", () => {
  const schedule = getQualificationSchedule("groq", [
    { status: 429, errorCode: "AI_RATE_LIMITED", retryAfterMs: 4_000 },
  ], [], {
    AI_QUALIFICATION_GROQ_MIN_INTERVAL_MS: "5000",
    AI_QUALIFICATION_GROQ_429_BACKOFF_MS: "7000",
  });

  assert.equal(schedule.minimumIntervalMs, 5_000);
  assert.equal(schedule.retryAfterMs, 4_000);
  assert.equal(schedule.delayMs, 7_000);
});


test("qualification scheduler observes rolling token and request usage separately from context capacity", () => {
  const now = Date.parse("2026-12-01T15:00:00.000Z");
  const usage = [0, 1, 2, 3].map((index) => ({
    observedAt: new Date(now - 59_000 + index * 100).toISOString(),
    inputTokens: 14_000,
    outputTokens: 1_000,
    requests: 1,
  }));
  const schedule = getQualificationSchedule("groq", [], usage, {
    AI_QUALIFICATION_GROQ_SOFT_TOKENS_PER_MINUTE: "60000",
    AI_QUALIFICATION_GROQ_SOFT_REQUESTS_PER_MINUTE: "4",
    AI_QUALIFICATION_GROQ_MIN_INTERVAL_MS: "0",
  }, now);

  assert.equal(schedule.observedTokensLastMinute, 60_000);
  assert.equal(schedule.observedRequestsLastMinute, 4);
  assert.equal(schedule.projectedTokensNextRequest, 15_000);
  assert.equal(schedule.quotaWaitMs, 1_000);
  assert.equal(schedule.delayMs, 1_000);
});

test("a later successful provider attempt clears the recent 429 streak but keeps its token usage", () => {
  const now = Date.parse("2026-12-01T15:00:00.000Z");
  const attempts = [
    {
      observedAt: new Date(now - 2_000).toISOString(),
      inputTokens: 18_000, outputTokens: 2_000, requests: 1,
      status: 429, errorCode: "AI_RATE_LIMITED", retryAfterMs: 75_000,
    },
    {
      observedAt: new Date(now - 1_000).toISOString(),
      inputTokens: 12_000, outputTokens: 1_000, requests: 1,
      status: 200,
    },
  ];
  const schedule = getQualificationSchedule("groq", [
    { status: 429, errorCode: "AI_RATE_LIMITED", retryAfterMs: 75_000 },
  ], attempts, {}, now);

  assert.equal(schedule.rateLimitStreak, 0);
  assert.equal(schedule.retryAfterMs, 0);
  assert.equal(schedule.observedTokensLastMinute, 33_000);
  assert.equal(schedule.observedRequestsLastMinute, 2);
  assert.equal(schedule.delayMs, 2_500);
});

test("qualification scheduler blocks a single observed request above the configured soft TPM", () => {
  const now = Date.parse("2026-12-01T15:00:00.000Z");
  const schedule = getQualificationSchedule("groq", [], [{
    observedAt: new Date(now - 1_000).toISOString(),
    inputTokens: 70_000,
    outputTokens: 2_000,
    requests: 1,
    status: 200,
  }], {
    AI_QUALIFICATION_GROQ_SOFT_TOKENS_PER_MINUTE: "60000",
    AI_QUALIFICATION_GROQ_MIN_INTERVAL_MS: "0",
  }, now);

  assert.equal(schedule.requestExceedsSoftTokenLimit, true);
  assert.equal(schedule.projectedTokensNextRequest, 72_000);
  assert.equal(schedule.quotaWaitMs, 0);
});

test("qualification scheduler allows another request when rolling usage is under both soft caps", () => {
  const now = Date.parse("2026-12-01T15:00:00.000Z");
  const usage = [{
    observedAt: new Date(now - 20_000).toISOString(),
    inputTokens: 10_000,
    outputTokens: 2_000,
    requests: 1,
  }];
  const schedule = getQualificationSchedule("groq", [], usage, {
    AI_QUALIFICATION_GROQ_SOFT_TOKENS_PER_MINUTE: "60000",
    AI_QUALIFICATION_GROQ_SOFT_REQUESTS_PER_MINUTE: "4",
    AI_QUALIFICATION_GROQ_MIN_INTERVAL_MS: "0",
  }, now);

  assert.equal(schedule.quotaWaitMs, 0);
  assert.equal(schedule.delayMs, 0);
});


test("provider diagnostics expose only sanitized provider messages", async () => {
  const prompt = "Notify Jane Doe at jane@example.com about 0803-123-4567";
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-groq-secret", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => new Response(JSON.stringify({
      error: { message: "Invalid request: " + prompt + "; authorization Bearer test-groq-secret" },
    }), { status: 400, headers: { "x-request-id": "groq-diagnostic-123" } }),
  });

  let reportedAttempt: import("../lib/ai/types").AIProviderAttempt | undefined;
  await assert.rejects(
    provider.generateText(
      { prompt },
      { ...context, task: "summarization", onProviderAttempt: (attempt) => { reportedAttempt = attempt; } },
    ),
    (error: unknown) => error instanceof AIProviderError &&
      error.providerMessage === "Provider message withheld because it may contain request content." &&
      error.providerRequestId === "groq-diagnostic-123",
  );
  assert.ok(reportedAttempt);
  assert.equal("providerMessage" in reportedAttempt, false);
});

test("provider diagnostics capture and redact plain-text Gemini error bodies", async () => {
  const provider = createGeminiProvider({
    env,
    fetchImpl: async () => new Response(
      "Authorization: Token test-gemini-secret; invalid model",
      { status: 400, headers: { "x-goog-request-id": "gemini-text-123" } },
    ),
  });

  await assert.rejects(
    provider.generateText({ prompt: "Create a task." }, { ...context, task: "summarization" }),
    (error: unknown) => error instanceof AIProviderError &&
      error.providerMessage === "Authorization=[REDACTED]; invalid model" &&
      error.providerRequestId === "gemini-text-123",
  );
});
