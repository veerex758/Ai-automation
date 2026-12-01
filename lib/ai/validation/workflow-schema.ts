import { z } from "zod";
import { AIProviderError } from "../errors";
import type { AIProviderId } from "../types";

const RegistryStepSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  nodeId: z.string().min(1),
  operationId: z.string().min(1),
  kind: z.enum(["trigger", "action"]),
  input: z.record(z.string(), z.unknown()),
}).strict();

const RegistryEdgeSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  source: z.string().min(1),
  target: z.string().min(1),
  label: z.enum(["next", "true", "false"]),
}).strict();

const RegistryPlanSchema = z.object({
  registrySteps: z.array(RegistryStepSchema).min(1).max(30),
  edges: z.array(RegistryEdgeSchema).max(90),
}).strict();

export const WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    registrySteps: {
      type: "array",
      minItems: 1,
      maxItems: 30,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" },
          nodeId: { type: "string", minLength: 1 },
          operationId: { type: "string", minLength: 1 },
          kind: { type: "string", enum: ["trigger", "action"] },
          input: { type: "object", additionalProperties: true },
        },
        required: ["id", "nodeId", "operationId", "kind", "input"],
      },
    },
    edges: {
      type: "array",
      maxItems: 90,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" },
          source: { type: "string", minLength: 1 },
          target: { type: "string", minLength: 1 },
          label: { type: "string", enum: ["next", "true", "false"] },
        },
        required: ["id", "source", "target", "label"],
      },
    },
  },
  required: ["registrySteps", "edges"],
} as const;

const LegacyDraftSchema = z.object({
  version: z.number().int(),
  nodes: z.array(z.unknown()),
  edges: z.array(z.unknown()),
}).strict();

export function parseStructuredJson<T = unknown>(
  content: unknown,
  provider: AIProviderId,
  validate?: (value: unknown, provider?: AIProviderId) => T,
): T {
  if (typeof content !== "string" || !content.trim()) {
    throw new AIProviderError({ provider, code: "AI_EMPTY_RESPONSE", message: "AI provider returned no content." });
  }
  const fence = String.fromCharCode(96).repeat(3);
  const trimmed = content.trim()
    .replace(new RegExp("^" + fence + "(?:json)?\\s*", "i"), "")
    .replace(new RegExp("\\s*" + fence + "$"), "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (cause) {
    throw new AIProviderError({ provider, code: "AI_INVALID_JSON", message: "AI provider returned invalid JSON.", cause });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AIProviderError({ provider, code: "AI_INVALID_OUTPUT", message: "Structured AI output must be a JSON object." });
  }
  return validate ? validate(parsed, provider) : parsed as T;
}

/** Envelope validation only; registered-node input and graph validation remain in the authoritative workflow API route. */
export function validateWorkflowPlannerEnvelope(value: unknown, mode: "registry" | "legacy", provider: AIProviderId): unknown {
  const result = (mode === "registry" ? RegistryPlanSchema : LegacyDraftSchema).safeParse(value);
  if (!result.success) {
    throw new AIProviderError({
      provider,
      code: "AI_UNSAFE_WORKFLOW",
      message: "Generated workflow did not match the expected response envelope.",
      validationIssues: result.error.issues.slice(0, 8).map((issue) => ({
        path: issue.path.map((part) => String(part)).join("."),
        code: issue.code,
      })),
    });
  }
  return result.data;
}
