import { z } from "zod";
import type { AITask } from "@/lib/ai/types";
import type { NodeDefinition } from "./types";

const taskSchema = z.enum([
  "lead_qualification",
  "data_extraction",
  "summarization",
  "workflow_debugging",
  "email_drafting",
]);

const inputSchema = z.object({
  task: taskSchema.default("summarization"),
  prompt: z.string().trim().min(1).max(12000),
  system: z.string().trim().min(1).max(4000),
  temperature: z.number().min(0).max(1).default(0.2),
  maxOutputTokens: z.number().int().min(32).max(2000).default(400),
}).strict();

const outputSchema = z.object({
  text: z.string().min(1).max(12000),
  provider: z.enum(["gemini", "groq", "cloudflare"]),
  model: z.string().min(1).max(100),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  fallbackUsed: z.boolean(),
}).strict();

export const aiNode: NodeDefinition = {
  id: "ai",
  name: "AI",
  icon: "brain-circuit",
  category: "ai",
  version: 1,
  auth: { type: "none" },
  triggers: [],
  actions: [{
    id: "generate_text",
    name: "Generate text",
    description: "Generates text through Rexnora's workspace AI gateway. The gateway selects an available provider and model using workspace settings, provider health, task qualification and automatic fallback. No provider-specific connection or model is selected on this step.",
    inputSchema,
    outputSchema,
    async run(ctx, rawInput) {
      const input = inputSchema.parse(rawInput);
      if (!ctx.ai) throw new Error("WORKSPACE_AI_GATEWAY_UNAVAILABLE");
      const result = await ctx.ai.generateText({
        task: input.task as AITask,
        prompt: input.prompt,
        system: input.system,
        temperature: input.temperature,
        maxOutputTokens: input.maxOutputTokens,
        operationId: ctx.idempotencyKey ?? (ctx.workflowStepId ? "rexnora:" + ctx.workflowStepId : undefined),
      });
      return outputSchema.parse(result);
    },
  }],
};
