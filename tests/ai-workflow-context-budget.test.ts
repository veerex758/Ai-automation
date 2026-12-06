import test from "node:test";
import assert from "node:assert/strict";
import { getExecutableNodeCatalog } from "../nodes/registry";
import { GROQ_GPT_OSS_MAX_REQUEST_BYTES, measureSerializedAIRequest } from "../lib/ai/context-budget";
import { createGeminiProvider } from "../lib/ai/providers/gemini";
import { createGroqProvider } from "../lib/ai/providers/groq";
import { createCloudflareProvider } from "../lib/ai/providers/cloudflare";
import { validateWorkflowPlannerEnvelope, WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA } from "../lib/ai/validation/workflow-schema";
import type { AIRequestContext, AIStructuredRequest } from "../lib/ai/types";

const nodeCatalog = getExecutableNodeCatalog();

const providers = [
  { provider: "gemini" as const, model: "gemini-3.8-flash" },
  { provider: "groq" as const, model: "openai/gpt-oss-120b" },
  { provider: "cloudflare" as const, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
] as const;

function serializeProviderRequest(
  provider: typeof providers[number]["provider"],
  model: string,
  request: AIStructuredRequest<unknown>,
): string {
  const adapter = provider === "gemini"
    ? createGeminiProvider({ env: { NODE_ENV: "test", GEMINI_API_KEY: "test-key" } })
    : provider === "groq"
      ? createGroqProvider({ env: { NODE_ENV: "test", GROQ_API_KEY: "test-key" } })
      : createCloudflareProvider({
        env: {
          NODE_ENV: "test",
          CLOUDFLARE_API_TOKEN: "test-token",
          CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        },
      });
  assert.equal(typeof adapter.serializeStructuredRequest, "function");
  return adapter.serializeStructuredRequest!(request, model);
}

const planner = {
  registrySteps: [
    { id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {} },
  ],
  edges: [],
};

for (const candidate of providers) {
  for (const scenario of [
    {
      name: "normal",
      starterType: "",
      crmProvider: "pipedrive",
      prompt: "When a new customer enquiry arrives, qualify it, route it for approval and notify the assigned team.",
    },
    ...([
      { crmProvider: "pipedrive", label: "Pipedrive" },
      { crmProvider: "zoho_crm", label: "Zoho CRM" },
      { crmProvider: "freshsales", label: "Freshsales" },
    ] as const).map((crm) => ({
      name: "real-estate starter (" + crm.label + ")",
      starterType: "real_estate",
      crmProvider: crm.crmProvider,
      prompt: "Qualify new buyer enquiries, check WhatsApp consent, notify the agency and sync the verified contact to " + crm.label + ".",
    })),
  ]) {
    test("real executable catalog fits " + candidate.provider + " for " + scenario.name, async () => {
      const { generateWorkflow } = await import("../lib/workflows/ai-workflow-generator.cjs");
      assert.ok(nodeCatalog.length > 0, "the real executable registry must not be empty");
      const measurements: Array<{
        pass: string;
        systemPromptBytes: number;
        requestBudgets: Array<Record<string, unknown>>;
        fitsAtLeastOneModel: boolean;
      }> = [];
      const selectedRequest: { value?: { systemPrompt: string; prompt: string } } = {};

      const result = await generateWorkflow({
        prompt: scenario.prompt,
        nodeCatalog,
        mode: "registry",
        starterType: scenario.starterType,
        crmProvider: scenario.crmProvider,
        env: { NODE_ENV: "test" },
        getRequestBudgets: ({ systemPrompt, prompt, maxOutputTokens }: {
          systemPrompt: string;
          prompt: string;
          maxOutputTokens: number;
        }) => {
          const serialized = serializeProviderRequest(candidate.provider, candidate.model, {
            systemPrompt,
            prompt,
            maxOutputTokens,
          });
          return [{
            provider: candidate.provider,
            model: candidate.model,
            ...measureSerializedAIRequest(
              candidate.provider,
              candidate.model,
              serialized,
              maxOutputTokens,
            ),
          }];
        },
        onPromptMeasure: (measurement: typeof measurements[number]) => {
          measurements.push(measurement);
        },
        gatewayGenerateStructured: async ({ systemPrompt, prompt }: {
          systemPrompt: string;
          prompt: string;
        }) => {
          selectedRequest.value = { systemPrompt, prompt };
          return {
            parsed: planner,
            modelUsed: candidate.model,
            fallbackUsed: false,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      });

      const capturedRequest = selectedRequest.value;
      assert.ok(capturedRequest, "the selected prompt must reach the provider gateway");
      assert.equal(measurements.length, 4, "all planner compaction passes must be measured");
      assert.ok(measurements.every((measurement) => measurement.requestBudgets.length === 1));
      const selectedBudget = result.promptContextBudget as unknown as {
        pass: string;
        systemPromptBytes: number;
        requestBudgets: Array<Record<string, unknown>>;
      };
      assert.equal(selectedBudget.pass, measurements.find((measurement) => measurement.fitsAtLeastOneModel)?.pass);
      assert.equal(result.saved, false);
      assert.equal(result.executed, false);
      assert.ok(selectedBudget.systemPromptBytes > 0);
      const budget = selectedBudget.requestBudgets[0] as unknown as Record<string, unknown>;
      assert.equal(budget.provider, candidate.provider);
      assert.equal(budget.model, candidate.model);
      assert.ok(Number(budget.preflightSerializedBytes) > 0);
      assert.ok(Number(budget.estimatedInputTokens) > 0);
      assert.equal(budget.fitsContext, true);
      if (result.planningMode === "two-stage") {
        assert.equal(result.requiresSchemaRepair, true);
      } else {
        assert.equal(result.requiresSchemaRepair, false);
      }
      if (scenario.starterType === "real_estate") {
        assert.match(capturedRequest.systemPrompt, /TRUSTED REAL-ESTATE STARTER CONTRACT/);
        assert.match(capturedRequest.systemPrompt, /timestamped recorded consent/);
        assert.match(capturedRequest.systemPrompt, /WhatsApp is optional: include at most one/);
        assert.match(
          capturedRequest.systemPrompt,
          new RegExp("selected CRM provider is " + scenario.crmProvider),
        );
        const crmNode = nodeCatalog.find((node) => node.id === scenario.crmProvider);
        assert.ok(crmNode, "the selected CRM must exist in the executable catalog");
        for (const operationId of ["search_contacts", "execute"]) {
          const operation = crmNode.actions.find((item) => item.id === operationId);
          assert.ok(operation?.inputSchema, scenario.crmProvider + "." + operationId + " must have a schema");
          assert.ok(
            capturedRequest.systemPrompt.includes('"id":"' + operationId + '"'),
            "the selected CRM operation ID must remain visible to the planner",
          );
          if (result.planningMode !== "two-stage") {
            const propertyNames = Object.keys(
              (operation.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
            );
            assert.ok(
              propertyNames.some((name) => capturedRequest.systemPrompt.includes('"'+name+'"')),
              "the selected CRM input shape must be included in the measured request",
            );
          }
        }
        if (result.planningMode === "two-stage") {
          assert.equal(result.requiresSchemaRepair, true);
          assert.match(capturedRequest.systemPrompt, /TWO-STAGE PLANNING/);
        } else {
          assert.equal(result.requiresSchemaRepair, false);
        }
      }
    });
  }
}

test("planner preserves AI_CONTEXT_TOO_LARGE when no real model budget fits any compaction pass", async () => {
  const { generateWorkflow } = await import("../lib/workflows/ai-workflow-generator.cjs");
  const error = await generateWorkflow({
    prompt: "Create a safe workflow.",
    nodeCatalog,
    mode: "registry",
    env: { NODE_ENV: "test" },
    getRequestBudgets: () => [{
      provider: "cloudflare",
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      requestBytes: 100_000,
      estimatedInputTokens: 100_000,
      outputTokenBudget: 2200,
      contextWindowTokens: 24_000,
      maxSafeInputTokens: 17_000,
      fitsContext: false,
    }],
    gatewayGenerateStructured: async () => assert.fail("No provider request should be sent when all candidate budgets fail"),
  }).then(() => null).catch((caught: unknown) => caught);

  assert.ok(error instanceof Error);
  assert.equal(error.message, "AI_CONTEXT_TOO_LARGE");
  assert.equal((error as Error & { code?: string }).code, "AI_CONTEXT_TOO_LARGE");
  assert.equal((error as Error & { promptContextBudget?: { pass?: string } }).promptContextBudget?.pass, "full");
});

test("schema repair compacts its selected registered schemas against the same model budgets", async () => {
  const { repairRegistryStepInputs } = await import("../lib/workflows/ai-workflow-generator.cjs");
  let budgetCalls = 0;
  const measurements: Array<{ pass: string; systemPromptBytes: number; requestBudgets: Array<Record<string, unknown>>; fitsAtLeastOneModel: boolean }> = [];
  const repairs = await repairRegistryStepInputs({
    prompt: "Start a manual workflow safely.",
    invalidSteps: [{
      id: "start",
      nodeId: "manual",
      operationId: "start",
      kind: "trigger",
      input: {},
      validationIssues: [{ path: "", code: "schema_completion_required" }],
    }],
    nodeCatalog,
    getRequestBudgets: ({ systemPrompt, prompt, maxOutputTokens }: {
      systemPrompt: string; prompt: string; maxOutputTokens: number;
    }) => {
      budgetCalls += 1;
      const serialized = JSON.stringify({ systemPrompt, prompt });
      return [{
        provider: "cloudflare",
        model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        ...measureSerializedAIRequest(
          "cloudflare",
          "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
          serialized,
          maxOutputTokens,
        ),
        fitsContext: budgetCalls > 1,
      }];
    },
    onPromptMeasure: (measurement: typeof measurements[number]) => {
      measurements.push(measurement);
    },
    gatewayGenerateStructured: async ({ task, stage, prompt }: {
      task: string; stage: string; prompt: string;
    }) => {
      assert.equal(task, "workflow_schema_repair");
      assert.equal(stage, "schema_repair");
      const parsed = JSON.parse(prompt);
      assert.equal(parsed.invalidOperationInputs[0].nodeId, "manual");
      return {
        parsed: { repairs: [{ id: "start", input: {} }] },
        modelUsed: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        fallbackUsed: false,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  });

  assert.equal(budgetCalls, 2);
  assert.deepEqual(measurements.map((measurement) => measurement.pass), [
    "schema-repair-full",
    "schema-repair-shape-only",
  ]);
  assert.equal(measurements[0].fitsAtLeastOneModel, false);
  assert.equal(measurements[1].fitsAtLeastOneModel, true);
  assert.ok(Number(measurements[0].requestBudgets[0].preflightSerializedBytes) > 0);
  assert.ok(Number(measurements[0].requestBudgets[0].estimatedInputTokens) > 0);
  assert.deepEqual(repairs, [{ id: "start", input: {} }]);
});

test("provider preflight serializers exactly match dispatched structured request bodies", async () => {
  const request: AIStructuredRequest<{ ok: boolean }> = {
    systemPrompt: "You are a safe Rexnora workflow planner.",
    prompt: "Return a minimal valid graph.",
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
    maxOutputTokens: 1800,
  };
  const context: AIRequestContext = {
    task: "workflow_generation",
    stage: "business_outcome",
    operationId: "context-budget-serializer-test",
    timeoutMs: 2_000,
  };
  const responseBody = JSON.stringify({
    choices: [{
      message: { content: JSON.stringify({ ok: true }) },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
  });

  const candidates = [
    {
      name: "Gemini",
      providerId: "gemini" as const,
      model: "gemini-3.8-flash",
      create: (fetchImpl: typeof fetch) => createGeminiProvider({
        env: { NODE_ENV: "test", GEMINI_API_KEY: "test-key" }, fetchImpl,
      }),
    },
    {
      name: "Groq GPT-OSS",
      providerId: "groq" as const,
      model: "openai/gpt-oss-120b",
      create: (fetchImpl: typeof fetch) => createGroqProvider({
        env: { NODE_ENV: "test", GROQ_API_KEY: "test-key" }, fetchImpl,
      }),
    },
    {
      name: "Cloudflare Workers AI",
      providerId: "cloudflare" as const,
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      create: (fetchImpl: typeof fetch) => createCloudflareProvider({
        env: {
          NODE_ENV: "test",
          CLOUDFLARE_API_TOKEN: "test-token",
          CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        },
        fetchImpl,
      }),
    },
  ];

  for (const candidate of candidates) {
    let dispatchedBody = "";
    const provider = candidate.create((async (_input, init) => {
      dispatchedBody = String(init?.body ?? "");
      return new Response(responseBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch);
    const modelRequest = { ...request, model: candidate.model };
    assert.equal(typeof provider.serializeStructuredRequest, "function");
    const preflightBody = provider.serializeStructuredRequest!(modelRequest, candidate.model);
    const budget = measureSerializedAIRequest(
      candidate.providerId,
      candidate.model,
      preflightBody,
      request.maxOutputTokens ?? 2200,
    );
    assert.ok(budget.requestBytes > 0, candidate.name + " should report serialized bytes");
    assert.ok(budget.estimatedInputTokens > 0, candidate.name + " should report estimated input tokens");
    await provider.generateStructured(modelRequest, context);
    assert.equal(dispatchedBody, preflightBody, candidate.name + " preflight must equal the actual HTTP body");
  }
});

test("ID-only planning is marked for mandatory schema completion", async () => {
  const { generateWorkflow } = await import("../lib/workflows/ai-workflow-generator.cjs");
  const measurements: Array<{ pass: string; fitsAtLeastOneModel: boolean }> = [];
  const result = await generateWorkflow({
    prompt: "Create a simple lead intake workflow with safe approval.",
    nodeCatalog,
    mode: "registry",
    env: { NODE_ENV: "test" },
    getRequestBudgets: ({ systemPrompt }: { systemPrompt: string }) => [{
      provider: "cloudflare",
      model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      requestBytes: Buffer.byteLength(systemPrompt, "utf8"),
      estimatedInputTokens: 100_000,
      outputTokenBudget: 2200,
      contextWindowTokens: 24_000,
      maxSafeInputTokens: 17_000,
      fitsContext: systemPrompt.includes("TWO-STAGE PLANNING"),
    }],
    onPromptMeasure: (measurement: typeof measurements[number]) => { measurements.push(measurement); },
    gatewayGenerateStructured: async () => ({
      parsed: {
        registrySteps: [{
          id: "start", nodeId: "manual", operationId: "start",
          kind: "trigger", input: {},
        }],
        edges: [],
      },
      modelUsed: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      fallbackUsed: false,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }),
  });
  assert.equal(measurements.length, 4);
  const twoStageMeasurement = measurements.find((measurement) => measurement.pass === "two-stage");
  assert.ok(twoStageMeasurement);
  assert.equal(twoStageMeasurement.fitsAtLeastOneModel, true);
  assert.equal(result.planningMode, "two-stage");
  assert.equal(result.requiresSchemaRepair, true);
});


test("unknown and custom model IDs fail closed during context preflight", () => {
  const serialized = JSON.stringify({
    model: "custom-model-with-unverified-context",
    messages: [{ role: "user", content: "Create a safe workflow." }],
  });
  const budget = measureSerializedAIRequest(
    "groq",
    "custom-model-with-unverified-context",
    serialized,
    2200,
  );
  assert.ok(budget.requestBytes > 0);
  assert.ok(budget.estimatedInputTokens > 0);
  assert.equal(budget.contextWindowTokens, undefined);
  assert.equal(budget.maxSafeInputTokens, undefined);
  assert.equal(budget.fitsContext, false);
});



test("large schema repair is split into measured batches without dropping or duplicating step IDs", async () => {
  const { repairRegistryStepInputs } = await import("../lib/workflows/ai-workflow-generator.cjs");
  const model = providers[2].model;
  const invalidSteps = Array.from({ length: 30 }, (_, index) => ({
    id: "crm-repair-" + index,
    nodeId: "pipedrive",
    operationId: "execute",
    kind: "action" as const,
    input: {},
    validationIssues: [{ path: "", code: "schema_completion_required" }],
  }));
  const measurements: Array<{ pass: string; fitsAtLeastOneModel: boolean }> = [];
  const observedBatches: string[][] = [];
  const repairs = await repairRegistryStepInputs({
    prompt: "Create a safe real-estate lead qualification workflow.",
    invalidSteps,
    nodeCatalog,
    getRequestBudgets: ({ systemPrompt, prompt, maxOutputTokens }: {
      systemPrompt: string;
      prompt: string;
      maxOutputTokens: number;
    }) => {
      const serialized = serializeProviderRequest("cloudflare", model, {
        systemPrompt,
        prompt,
        maxOutputTokens,
      });
      const measured = measureSerializedAIRequest("cloudflare", model, serialized, maxOutputTokens);
      const targetCount = (JSON.parse(prompt) as { invalidOperationInputs: unknown[] }).invalidOperationInputs.length;
      // A deliberately stricter test-only ceiling forces the batching branch
      // while still requiring every singleton to pass the real Cloudflare
      // serializer and its actual context estimator.
      return [{
        provider: "cloudflare",
        model,
        ...measured,
        fitsContext: measured.fitsContext && targetCount <= 3,
      }];
    },
    onPromptMeasure: (measurement: { pass: string; fitsAtLeastOneModel: boolean }) => {
      measurements.push(measurement);
    },
    gatewayGenerateStructured: async ({ task, stage, prompt }: {
      task: string;
      stage: string;
      prompt: string;
    }) => {
      assert.equal(task, "workflow_schema_repair");
      assert.equal(stage, "schema_repair");
      const payload = JSON.parse(prompt) as {
        invalidOperationInputs: Array<{ id: string; nodeId: string; operationId: string; inputSchema: unknown }>;
      };
      assert.ok(payload.invalidOperationInputs.length <= 3);
      assert.ok(payload.invalidOperationInputs.length > 0);
      assert.ok(payload.invalidOperationInputs.every((target) =>
        target.nodeId === "pipedrive" && target.operationId === "execute" && target.inputSchema,
      ));
      observedBatches.push(payload.invalidOperationInputs.map((target) => target.id));
      return {
        parsed: {
          repairs: payload.invalidOperationInputs.map((target) => ({ id: target.id, input: {} })),
        },
        modelUsed: model,
        fallbackUsed: false,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  });

  const observedIds = observedBatches.flat();
  assert.ok(observedBatches.length > 1);
  assert.equal(observedIds.length, 30);
  assert.equal(new Set(observedIds).size, 30);
  assert.deepEqual(observedIds, invalidSteps.map((step) => step.id));
  assert.equal(repairs.length, 30);
  assert.deepEqual(repairs.map((repair) => repair.id), invalidSteps.map((step) => step.id));
  assert.ok(measurements.length > observedBatches.length);
  assert.ok(measurements.some((measurement) => !measurement.fitsAtLeastOneModel),
    "oversized initial/combined batches must be measured as non-fitting");
  assert.ok(measurements.some((measurement) => measurement.fitsAtLeastOneModel),
    "each accepted repair batch must pass the exact serialized Cloudflare context budget");
});

for (const crmProvider of ["pipedrive", "zoho_crm", "freshsales"] as const) {
  test("Cloudflare schema completion fits exact " + crmProvider + " real-estate CRM contracts", async () => {
    const { repairRegistryStepInputs } = await import("../lib/workflows/ai-workflow-generator.cjs");
    const crmNode = nodeCatalog.find((node) => node.id === crmProvider);
    assert.ok(crmNode, crmProvider + " must exist in the executable catalog");
    const operationIds = ["search_contacts", "execute"] as const;
    const invalidSteps = operationIds.map((operationId, index) => {
      const operation = crmNode.actions.find((item) => item.id === operationId);
      assert.ok(operation?.inputSchema, crmProvider + "." + operationId + " must have an input schema");
      return {
        id: "crm-step-" + index,
        nodeId: crmProvider,
        operationId,
        kind: "action" as const,
        input: {},
        validationIssues: [{ path: "", code: "schema_completion_required" }],
      };
    });
    const measurements: Array<{ pass: string; fitsAtLeastOneModel: boolean }> = [];
    const repairs = await repairRegistryStepInputs({
      prompt: "Qualify a property lead and safely synchronize the verified contact to " + crmProvider + ".",
      invalidSteps,
      nodeCatalog,
      getRequestBudgets: ({ systemPrompt, prompt, maxOutputTokens }: {
        systemPrompt: string;
        prompt: string;
        maxOutputTokens: number;
      }) => {
        const serialized = serializeProviderRequest("cloudflare", providers[2].model, {
          systemPrompt,
          prompt,
          maxOutputTokens,
        });
        return [{
          provider: "cloudflare",
          model: providers[2].model,
          ...measureSerializedAIRequest("cloudflare", providers[2].model, serialized, maxOutputTokens),
        }];
      },
      onPromptMeasure: (measurement: { pass: string; fitsAtLeastOneModel: boolean }) => {
        measurements.push(measurement);
      },
      gatewayGenerateStructured: async ({ task, stage, prompt }: {
        task: string;
        stage: string;
        prompt: string;
      }) => {
        assert.equal(task, "workflow_schema_repair");
        assert.equal(stage, "schema_repair");
        const payload = JSON.parse(prompt) as {
          invalidOperationInputs: Array<{ nodeId: string; operationId: string; inputSchema: { additionalProperties?: boolean } }>;
        };
        assert.equal(payload.invalidOperationInputs.length, 2);
        for (const operationId of operationIds) {
          const target = payload.invalidOperationInputs.find((item) => item.operationId === operationId);
          assert.equal(target?.nodeId, crmProvider);
          assert.equal(target?.inputSchema.additionalProperties, false);
        }
        return {
          parsed: {
            repairs: [
              { id: "crm-step-0", input: { email: "{{qualify.email}}" } },
              {
                id: "crm-step-1",
                input: {
                  email: "{{qualify.email}}",
                  firstName: "{{qualify.firstName}}",
                  lastName: "{{qualify.lastName}}",
                },
              },
            ],
          },
          modelUsed: providers[2].model,
          fallbackUsed: false,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    });

    assert.ok(measurements.length >= 1);
    assert.ok(measurements.every((measurement) => measurement.fitsAtLeastOneModel));
    assert.deepEqual(repairs, [
      { id: "crm-step-0", input: { email: "{{qualify.email}}" } },
      {
        id: "crm-step-1",
        input: {
          email: "{{qualify.email}}",
          firstName: "{{qualify.firstName}}",
          lastName: "{{qualify.lastName}}",
        },
      },
    ]);
  });
}


test("provider adapters reject unverified model IDs before network dispatch", async () => {
  const unknownModel = "custom-unverified-context-model";
  const context: AIRequestContext = {
    task: "workflow_generation",
    stage: "business_outcome",
    operationId: "123e4567-e89b-42d3-a456-426614174000",
  };
  const adapters = [
    {
      provider: createGeminiProvider({
        env: { NODE_ENV: "test", GEMINI_API_KEY: "test-key" },
        fetchImpl: async () => assert.fail("Gemini must not receive an unverified model request"),
      }),
      id: "gemini",
    },
    {
      provider: createGroqProvider({
        env: { NODE_ENV: "test", GROQ_API_KEY: "test-key" },
        fetchImpl: async () => assert.fail("Groq must not receive an unverified model request"),
      }),
      id: "groq",
    },
    {
      provider: createCloudflareProvider({
        env: {
          NODE_ENV: "test",
          CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
          CLOUDFLARE_API_TOKEN: "test-token",
        },
        fetchImpl: async () => assert.fail("Cloudflare must not receive an unverified model request"),
      }),
      id: "cloudflare",
    },
  ] as const;

  for (const candidate of adapters) {
    const attempts: Array<{ errorCode?: string; status?: number }> = [];
    await assert.rejects(
      candidate.provider.generateStructured({
        model: unknownModel,
        systemPrompt: "Safe planner.",
        prompt: "Build a workflow.",
        maxOutputTokens: 100,
      }, {
        ...context,
        onProviderAttempt: (attempt) => attempts.push({
          errorCode: attempt.errorCode,
          status: attempt.status,
        }),
      }),
      (error: unknown) => error instanceof Error &&
        (error as Error & { code?: string }).code === "AI_REQUEST_TOO_LARGE",
    );
    assert.deepEqual(attempts, [{ errorCode: "AI_REQUEST_TOO_LARGE", status: 413 }]);
  }
});


test("Groq GPT-OSS uses a conservative context budget after the staging 413", () => {
  const model = "openai/gpt-oss-120b";
  const small = measureSerializedAIRequest(
    "groq",
    model,
    JSON.stringify({ prompt: "Create a safe workflow." }),
    2200,
  );
  assert.equal(small.contextWindowTokens, 131_072);
  assert.equal(small.contextUtilizationLimit, 0.65);
  assert.equal(small.maxSafeInputTokens, 82_484);
  assert.equal(small.fitsContext, true);

  const oversized = measureSerializedAIRequest(
    "groq",
    model,
    JSON.stringify({ prompt: "x".repeat(245_000) }),
    2200,
  );
  assert.ok(oversized.estimatedInputTokens > 82_484);
  assert.equal(oversized.fitsContext, false,
    "a prompt near the previous ~102K estimate must compact before Groq dispatch");
});

test("Groq adapter blocks prompts outside the conservative GPT-OSS budget before network dispatch", async () => {
  let dispatched = false;
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-key", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => {
      dispatched = true;
      throw new Error("Groq must not receive an over-budget planner request");
    },
  });
  const error = await provider.generateStructured({
    systemPrompt: "Safe workflow planner.",
    prompt: "x".repeat(245_000),
    maxOutputTokens: 2200,
  }, {
    task: "workflow_generation",
    stage: "business_outcome",
    operationId: "groq-context-preflight-test",
  }).then(() => null).catch((caught: unknown) => caught);

  assert.ok(error instanceof Error);
  assert.equal((error as Error & { code?: string }).code, "AI_REQUEST_TOO_LARGE");
  assert.equal(dispatched, false);
});


test("Groq GPT-OSS rejects requests above its serialized-byte ceiling even when token budget fits", () => {
  const model = "openai/gpt-oss-120b";
  const withinByteCeiling = measureSerializedAIRequest(
    "groq",
    model,
    "x".repeat(GROQ_GPT_OSS_MAX_REQUEST_BYTES),
    2200,
  );
  assert.equal(withinByteCeiling.requestBytes, GROQ_GPT_OSS_MAX_REQUEST_BYTES);
  assert.equal(withinByteCeiling.maxRequestBytes, GROQ_GPT_OSS_MAX_REQUEST_BYTES);
  assert.ok(withinByteCeiling.estimatedInputTokens < 82_484);
  assert.equal(withinByteCeiling.fitsContext, true);

  const overByteCeiling = measureSerializedAIRequest(
    "groq",
    model,
    "x".repeat(GROQ_GPT_OSS_MAX_REQUEST_BYTES + 1),
    2200,
  );
  assert.equal(overByteCeiling.requestBytes, GROQ_GPT_OSS_MAX_REQUEST_BYTES + 1);
  assert.ok(overByteCeiling.estimatedInputTokens < 82_484,
    "the test must isolate the byte constraint from the token constraint");
  assert.equal(overByteCeiling.fitsContext, false);
});

test("Cloudflare request eligibility remains governed by its configured context budget", () => {
  const request = "x".repeat(20_000);
  const budget = measureSerializedAIRequest(
    "cloudflare",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    request,
    2200,
  );
  assert.equal(budget.requestBytes, 20_000);
  assert.equal(budget.maxRequestBytes, undefined);
  assert.equal(budget.fitsContext, true);
});


test("workflow planner schema and validator agree on the strict registry envelope", () => {
  assert.deepEqual(WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA.required, ["status", "registrySteps", "edges", "clarificationQuestions"]);
  assert.equal(WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA.additionalProperties, false);

  const valid = validateWorkflowPlannerEnvelope({
    status: "ready",
    registrySteps: [{
      id: "start",
      nodeId: "manual",
      operationId: "start",
      kind: "trigger",
      input: {},
    }],
    edges: [],
    clarificationQuestions: [],
  }, "registry", "cloudflare");
  assert.ok(valid && typeof valid === "object");

  let caught: unknown;
  try {
    validateWorkflowPlannerEnvelope({ status: "ready", registrySteps: [], edges: [], clarificationQuestions: [] }, "registry", "cloudflare");
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error);
  assert.equal((caught as Error & { code?: string }).code, "AI_UNSAFE_WORKFLOW");
  const issues = (caught as Error & { validationIssues?: Array<{ path: string; code: string }> }).validationIssues ?? [];
  assert.ok(issues.some((issue) => issue.path === "registrySteps" && issue.code === "custom"));

  let malformedStep: unknown;
  try {
    validateWorkflowPlannerEnvelope({
      status: "ready",
      registrySteps: [{
        id: "start", nodeId: "manual", operationId: "start",
        kind: "trigger", input: {}, inventedField: true,
      }],
      edges: [],
      clarificationQuestions: [],
    }, "registry", "cloudflare");
  } catch (error) {
    malformedStep = error;
  }
  assert.ok(malformedStep instanceof Error);
  assert.equal((malformedStep as Error & { code?: string }).code, "AI_UNSAFE_WORKFLOW");
  const malformedIssues = (malformedStep as Error & { validationIssues?: Array<{ path: string; code: string }> }).validationIssues ?? [];
  assert.ok(malformedIssues.some((issue) => issue.path === "registrySteps.0" && issue.code === "unrecognized_keys"));

  let malformedEdge: unknown;
  try {
    validateWorkflowPlannerEnvelope({
      status: "ready",
      registrySteps: [{
        id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {},
      }],
      edges: [{ id: "bad", source: "start", target: "missing", label: "sideways" }],
      clarificationQuestions: [],
    }, "registry", "cloudflare");
  } catch (error) {
    malformedEdge = error;
  }
  assert.ok(malformedEdge instanceof Error);
  assert.equal((malformedEdge as Error & { code?: string }).code, "AI_UNSAFE_WORKFLOW");
  const edgeIssues = (malformedEdge as Error & { validationIssues?: Array<{ path: string; code: string }> }).validationIssues ?? [];
  assert.ok(edgeIssues.some((issue) => issue.path === "edges.0.label" && issue.code === "invalid_value"));
});


test("real-estate planner only retrieves WhatsApp schema when requested", async () => {
  const { selectedPlannerSchemaKeys } = await import("../lib/workflows/ai-workflow-generator.cjs");
  const withoutWhatsApp = selectedPlannerSchemaKeys(
    nodeCatalog,
    "Qualify new property enquiries, notify the agency and sync each lead to Pipedrive.",
    "real_estate",
    "pipedrive",
  );
  assert.equal(withoutWhatsApp.has("whatsapp_business:action:send_template"), false);

  const withWhatsApp = selectedPlannerSchemaKeys(
    nodeCatalog,
    "Qualify enquiries and send an approved WhatsApp template only when explicit consent is recorded.",
    "real_estate",
    "pipedrive",
  );
  assert.equal(withWhatsApp.has("whatsapp_business:action:send_template"), true);
});


test("Groq adapter blocks a byte-over-budget request before network dispatch when tokens still fit", async () => {
  let dispatched = false;
  const attempts: Array<{ requestBytes?: number; maxRequestBytes?: number; estimatedInputTokens?: number; errorCode?: string }> = [];
  const provider = createGroqProvider({
    env: { NODE_ENV: "test", GROQ_API_KEY: "test-key", GROQ_AI_MODEL: "openai/gpt-oss-120b" },
    fetchImpl: async () => {
      dispatched = true;
      throw new Error("A byte-over-budget request must not reach Groq.");
    },
  });
  const result = await provider.generateStructured({
    systemPrompt: "Safe planner.",
    prompt: "x".repeat(64_000),
    maxOutputTokens: 100,
  }, {
    task: "workflow_generation",
    stage: "business_outcome",
    operationId: "groq-byte-preflight-test",
    onProviderAttempt: (attempt) => attempts.push({
      requestBytes: attempt.requestBytes,
      maxRequestBytes: attempt.maxRequestBytes,
      estimatedInputTokens: attempt.estimatedInputTokens,
      errorCode: attempt.errorCode,
    }),
  }).then(() => null).catch((error: unknown) => error);

  assert.ok(result instanceof Error);
  assert.equal((result as Error & { code?: string }).code, "AI_REQUEST_TOO_LARGE");
  assert.equal(dispatched, false);
  assert.equal(attempts.length, 1);
  assert.ok(Number(attempts[0].requestBytes) > GROQ_GPT_OSS_MAX_REQUEST_BYTES);
  assert.equal(attempts[0].maxRequestBytes, GROQ_GPT_OSS_MAX_REQUEST_BYTES);
  assert.ok(Number(attempts[0].estimatedInputTokens) < 82_484);
  assert.equal(attempts[0].errorCode, "AI_REQUEST_TOO_LARGE");
});


test("planner compacts for the primary provider before accepting a larger fallback context", async () => {
  const { generateWorkflow } = await import("../lib/workflows/ai-workflow-generator.cjs");
  let budgetCall = 0;
  let chosenSystemPrompt = "";
  const result = await generateWorkflow({
    prompt: "Create a safe property enquiry workflow.",
    nodeCatalog,
    mode: "registry",
    env: { NODE_ENV: "test" },
    getRequestBudgets: () => {
      budgetCall += 1;
      const groqBytesByPass = [100_000, 45_000, 60_000, 55_000];
      const groqRequestBytes = groqBytesByPass[budgetCall - 1] ?? 100_000;
      const primaryFits = groqRequestBytes <= GROQ_GPT_OSS_MAX_REQUEST_BYTES;
      return [
        {
          provider: "groq", model: "openai/gpt-oss-120b",
          requestBytes: groqRequestBytes,
          estimatedInputTokens: 20_000, outputTokenBudget: 2200,
          contextWindowTokens: 131_072, contextUtilizationLimit: 0.65,
          maxSafeInputTokens: 82_484, maxRequestBytes: 64_000,
          fitsContext: primaryFits,
        },
        {
          provider: "gemini", model: "gemini-3.8-flash",
          requestBytes: 100_000, estimatedInputTokens: 20_000,
          outputTokenBudget: 2200, contextWindowTokens: 1_048_576,
          contextUtilizationLimit: 0.82, maxSafeInputTokens: 858_000,
          fitsContext: true,
        },
      ];
    },
    gatewayGenerateStructured: async ({ systemPrompt }: { systemPrompt: string }) => {
      chosenSystemPrompt = systemPrompt;
      return {
        parsed: {
          registrySteps: [{
            id: "start", nodeId: "manual", operationId: "start",
            kind: "trigger", input: {},
          }],
          edges: [],
        },
        modelUsed: "openai/gpt-oss-120b",
        fallbackUsed: false,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  });

  assert.equal(budgetCall, 4, "all compaction candidates should be measured before choosing");
  assert.equal(result.planningMode, "two-stage");
  assert.match(chosenSystemPrompt, /TWO-STAGE PLANNING/);
  assert.ok(result.promptContextBudget, "selected planner must expose its request-budget diagnostics");
  const selectedBudget = result.promptContextBudget as unknown as {
    preferredProvider?: string;
    fitsPreferredProvider?: boolean;
    requestBudgets: Array<{ provider: string; fitsContext: boolean; requestBytes?: number }>;
  };
  assert.equal(selectedBudget.preferredProvider, "groq");
  assert.equal(selectedBudget.fitsPreferredProvider, true);
  assert.equal(selectedBudget.requestBudgets.find((budget) => budget.provider === "groq")?.fitsContext, true);
  assert.equal(selectedBudget.requestBudgets.find((budget) => budget.provider === "groq")?.requestBytes, 45_000,
    "planner must choose the smallest candidate that fits Groq, not just the first fitting candidate");
});


test("workflow planner rejects disconnected nodes, cycles and invalid IF branch topology with exact issues", () => {
  const validTrigger = {
    id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {},
  };
  const validAction = {
    id: "notify", nodeId: "email", operationId: "send_email", kind: "action",
    input: { to: "ops@example.test", subject: "Lead", text: "New lead" },
  };

  const rejectedIssues = (value: Record<string, unknown>) => {
    try {
      validateWorkflowPlannerEnvelope({
        status: "ready",
        clarificationQuestions: [],
        ...value,
      }, "registry", "cloudflare");
      assert.fail("Expected the unsafe graph to be rejected");
    } catch (error) {
      assert.equal((error as Error & { code?: string }).code, "AI_UNSAFE_WORKFLOW");
      return (error as Error & { validationIssues?: Array<{ path: string; code: string }> }).validationIssues ?? [];
    }
  };

  const disconnected = rejectedIssues({
    registrySteps: [validTrigger, validAction], edges: [],
  });
  assert.ok(disconnected.some((issue) => issue.code === "unreachable_step"));

  const cyclic = rejectedIssues({
    registrySteps: [validTrigger, validAction],
    edges: [
      { id: "e1", source: "start", target: "notify", label: "next" },
      { id: "e2", source: "notify", target: "start", label: "next" },
    ],
  });
  assert.ok(cyclic.some((issue) => issue.code === "cycle_detected"));

  const invalidBranch = rejectedIssues({
    registrySteps: [
      validTrigger,
      { id: "condition", nodeId: "if", operationId: "evaluate", kind: "action", input: {} },
      validAction,
    ],
    edges: [
      { id: "e1", source: "start", target: "condition", label: "next" },
      { id: "e2", source: "condition", target: "notify", label: "next" },
    ],
  });
  assert.ok(invalidBranch.some((issue) => issue.code === "if_requires_true_and_false_branches"));
});

test("workflow planner still accepts a minimal connected acyclic graph", () => {
  const accepted = validateWorkflowPlannerEnvelope({
    status: "ready",
    registrySteps: [
      { id: "start", nodeId: "manual", operationId: "start", kind: "trigger", input: {} },
      {
        id: "notify", nodeId: "email", operationId: "send_email", kind: "action",
        input: { to: "ops@example.test", subject: "Lead", text: "New lead" },
      },
    ],
    edges: [{ id: "next", source: "start", target: "notify", label: "next" }],
    clarificationQuestions: [],
  }, "registry", "cloudflare");
  assert.ok(accepted && typeof accepted === "object");
});
