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

const ClarificationQuestionSchema = z.string().trim().min(8).max(400);

const RegistryPlanSchema = z.object({
  status: z.enum(["ready", "needs_clarification"]),
  registrySteps: z.array(RegistryStepSchema).max(30),
  edges: z.array(RegistryEdgeSchema).max(90),
  clarificationQuestions: z.array(ClarificationQuestionSchema).max(3),
}).strict().superRefine((value, context) => {
  if (value.status === "needs_clarification") {
    if (value.registrySteps.length !== 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["registrySteps"], message: "Clarification responses cannot contain workflow steps." });
    }
    if (value.edges.length !== 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["edges"], message: "Clarification responses cannot contain workflow edges." });
    }
    if (value.clarificationQuestions.length < 1) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["clarificationQuestions"], message: "Ask at least one clarification question." });
    }
    return;
  }

  if (value.registrySteps.length < 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["registrySteps"], message: "Ready plans require at least one step." });
  }
  if (value.clarificationQuestions.length !== 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["clarificationQuestions"], message: "Ready plans cannot contain clarification questions." });
  }
});

export const WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: ["ready", "needs_clarification"] },
    registrySteps: {
      type: "array",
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
    clarificationQuestions: {
      type: "array",
      maxItems: 3,
      items: { type: "string", minLength: 8, maxLength: 400 },
    },
  },
  required: ["status", "registrySteps", "edges", "clarificationQuestions"],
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

function plannerGraphIssues(plan: z.infer<typeof RegistryPlanSchema>): Array<{ path: string; code: string }> {
  const issues: Array<{ path: string; code: string }> = [];
  const steps = plan.registrySteps;
  const edges = plan.edges;
  const byId = new Map<string, (typeof steps)[number]>();
  const edgeIds = new Set<string>();
  const outgoing = new Map<string, Array<(typeof edges)[number]>>();
  const adjacency = new Map<string, string[]>();

  steps.forEach((step, index) => {
    if (byId.has(step.id)) issues.push({ path: `registrySteps.${index}.id`, code: "duplicate_step_id" });
    byId.set(step.id, step);
    adjacency.set(step.id, []);
    outgoing.set(step.id, []);
  });
  edges.forEach((edge, index) => {
    if (edgeIds.has(edge.id)) issues.push({ path: `edges.${index}.id`, code: "duplicate_edge_id" });
    edgeIds.add(edge.id);
    if (!byId.has(edge.source)) issues.push({ path: `edges.${index}.source`, code: "unknown_source_step" });
    if (!byId.has(edge.target)) issues.push({ path: `edges.${index}.target`, code: "unknown_target_step" });
    if (edge.source === edge.target) issues.push({ path: `edges.${index}`, code: "self_loop" });
    const source = byId.get(edge.source);
    if (source && edge.label !== "next" && source.nodeId !== "if") {
      issues.push({ path: `edges.${index}.label`, code: "branch_label_requires_if" });
    }
    if (byId.has(edge.source) && byId.has(edge.target)) {
      adjacency.get(edge.source)!.push(edge.target);
      outgoing.get(edge.source)!.push(edge);
    }
  });

  const triggers = steps.filter((step) => step.kind === "trigger");
  if (triggers.length !== 1 || steps[0]?.kind !== "trigger") {
    issues.push({ path: "registrySteps", code: "exactly_one_trigger_must_be_first" });
  }
  for (const step of steps) {
    const links = outgoing.get(step.id) ?? [];
    if (step.nodeId === "if" && links.length > 0) {
      const labels = links.map((edge) => edge.label).sort();
      if (links.length !== 2 || labels[0] !== "false" || labels[1] !== "true") {
        issues.push({ path: "edges", code: "if_requires_true_and_false_branches" });
      }
    } else if (step.nodeId !== "if" && links.some((edge) => edge.label !== "next")) {
      issues.push({ path: "edges", code: "ordinary_step_requires_next_edge" });
    } else if (step.nodeId !== "if" && links.length > 1) {
      issues.push({ path: "edges", code: "ordinary_step_cannot_fan_out" });
    }
  }

  if (triggers.length === 1) {
    const visited = new Set<string>();
    const stack = [triggers[0]!.id];
    while (stack.length) {
      const current = stack.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      stack.push(...(adjacency.get(current) ?? []));
    }
    for (const step of steps) {
      if (!visited.has(step.id)) issues.push({ path: "registrySteps", code: "unreachable_step" });
    }
  }

  const indegree = new Map<string, number>(steps.map((step) => [step.id, 0]));
  for (const targets of adjacency.values()) for (const target of targets) {
    indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }
  const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id);
  let visitedCount = 0;
  while (queue.length) {
    const current = queue.shift()!;
    visitedCount += 1;
    for (const target of adjacency.get(current) ?? []) {
      const next = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, next);
      if (next === 0) queue.push(target);
    }
  }
  if (visitedCount !== steps.length) issues.push({ path: "edges", code: "cycle_detected" });
  return issues.slice(0, 8);
}

/** Validate response structure and graph safety before registered input validation. */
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
  if (mode === "registry") {
    const plan = result.data as z.infer<typeof RegistryPlanSchema>;
    if (plan.status === "ready") {
      const issues = plannerGraphIssues(plan);
      if (issues.length) {
        throw new AIProviderError({
          provider,
          code: "AI_UNSAFE_WORKFLOW",
          message: "Generated workflow graph failed topology validation.",
          validationIssues: issues,
        });
      }
    }
  }
  return result.data;
}
