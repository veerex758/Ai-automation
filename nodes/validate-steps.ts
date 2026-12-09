import { findOperation } from "./registry";
import type { RegisteredWorkflowStep } from "./workflow-runner";

const VARIABLE_PATTERN = /\{\{([a-zA-Z0-9_-]{1,64}(?:\.[a-zA-Z0-9_-]{1,64})*)\}\}/g;
const EXACT_VARIABLE_PATTERN = /^\{\{[a-zA-Z0-9_-]{1,64}(?:\.[a-zA-Z0-9_-]{1,64})*\}\}$/;
const FORBIDDEN_VARIABLE_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function visitStrings(value: unknown, visit: (value: string) => void): void {
  if (typeof value === "string") {
    visit(value);
  } else if (Array.isArray(value)) {
    value.forEach((item) => visitStrings(item, visit));
  } else if (isRecord(value)) {
    Object.values(value).forEach((item) => visitStrings(item, visit));
  }
}

function validateVariableReferences(value: unknown, earlierStepIds: ReadonlySet<string>): boolean {
  let valid = true;
  visitStrings(value, (raw) => {
    const matches = [...raw.matchAll(VARIABLE_PATTERN)];
    if (raw.includes("{{") && matches.length === 0) {
      valid = false;
      return;
    }
    for (const match of matches) {
      const parts = match[1].split(".");
      if (parts.length < 2 || parts.some((part) => FORBIDDEN_VARIABLE_SEGMENTS.has(part)) ||
          !earlierStepIds.has(parts[0])) {
        valid = false;
      }
    }
  });
  return valid;
}

function substituteVariableValues(value: unknown, schema: unknown): unknown {
  const schemaRecord = isRecord(schema) ? schema : {};
  if (typeof value === "string") {
    if (!/\{\{[^{}]+\}\}/.test(value)) return value;
    const replacement = schemaRecord.type === "number" || schemaRecord.type === "integer" ? 1
      : schemaRecord.type === "boolean" ? true
        : schemaRecord.type === "object" ? {}
          : schemaRecord.type === "array" ? []
            : schemaRecord.format === "email" && EXACT_VARIABLE_PATTERN.test(value) ? "mock@example.test"
              : "mock";
    if (EXACT_VARIABLE_PATTERN.test(value)) return replacement;
    return value.replace(VARIABLE_PATTERN, () => String(replacement));
  }
  if (Array.isArray(value)) {
    const itemSchema = schemaRecord.items;
    return value.map((item) => substituteVariableValues(item, itemSchema));
  }
  if (isRecord(value)) {
    const properties = isRecord(schemaRecord.properties) ? schemaRecord.properties : {};
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      substituteVariableValues(item, properties[key] ?? schemaRecord.additionalProperties),
    ]));
  }
  return value;
}

export function validateRegisteredSteps(value: unknown): { steps?: RegisteredWorkflowStep[]; error?: string; validationIssues?: Array<{ path: string; code: string }>; invalidStepIds?: string[] } {
  if (!Array.isArray(value) || value.length < 1 || value.length > 30) return { error: "Registry workflows require between 1 and 30 steps." };
  const steps: RegisteredWorkflowStep[] = [];
  const seen = new Set<string>();
  const invalidStepIds: string[] = [];
  const validationIssues: Array<{ path: string; code: string }> = [];
  let invalidVariableReference = false;
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return { error: "Each registry step must be an object." };
    const step = candidate as Record<string, unknown>;
    const branchValue = step.branch;
    const branchPathsValue = step.branchPaths;
    const loopValue = step.loop;
    const connectionId = step.connectionId;
    if (connectionId !== undefined && (typeof connectionId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(connectionId))) {
      return { error: "A selected connection must be a valid connection ID.", validationIssues: [{ path: `registrySteps.${steps.length}.connectionId`, code: "invalid_connection_id" }] };
    }
    if (typeof step.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(step.id) || seen.has(step.id) ||
      typeof step.nodeId !== "string" || typeof step.operationId !== "string" ||
      (step.kind !== "trigger" && step.kind !== "action") || !("input" in step) ||
      (branchValue !== undefined && branchPathsValue !== undefined) ||
      (branchPathsValue !== undefined && (!Array.isArray(branchPathsValue) || branchPathsValue.length < 1 || branchPathsValue.length > 60 || branchPathsValue.some((path) => !Array.isArray(path) || path.length < 1 || path.length > 30 || path.some((predicate) => !predicate || typeof predicate !== "object" || Array.isArray(predicate) || typeof (predicate as Record<string, unknown>).fromStepId !== "string" || typeof (predicate as Record<string, unknown>).route !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test((predicate as Record<string, unknown>).fromStepId as string) || !/^[a-zA-Z0-9_-]{1,40}$/.test((predicate as Record<string, unknown>).route as string))))) ||
      (branchValue !== undefined && (!branchValue || typeof branchValue !== "object" || Array.isArray(branchValue) ||
        typeof (branchValue as Record<string, unknown>).fromStepId !== "string" ||
        typeof (branchValue as Record<string, unknown>).route !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test((branchValue as Record<string, unknown>).fromStepId as string) ||
        !/^[a-zA-Z0-9_-]{1,40}$/.test((branchValue as Record<string, unknown>).route as string)))) {
      return { error: "Registry steps must have unique IDs, a registered operation, a kind, and input.", validationIssues: [{ path: `registrySteps.${steps.length}`, code: "invalid_step_shape" }] };
    }
    const branch = branchValue as { fromStepId: string; route: string } | undefined;
    const branchPaths = branchPathsValue as Array<Array<{ fromStepId: string; route: string }>> | undefined;
    const loop = loopValue as { sourceStepId: string; itemAs?: string; indexAs?: string; maxIterations?: number } | undefined;
    if (loopValue !== undefined && (!loopValue || typeof loopValue !== "object" || Array.isArray(loopValue) || step.kind !== "action" || ["wait", "approval"].includes(String(step.nodeId)) || step.id.length > 50 || Object.keys(loopValue).some((key) => !["sourceStepId", "itemAs", "indexAs", "maxIterations"].includes(key)) || typeof loop?.sourceStepId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(loop.sourceStepId) || (loop.itemAs !== undefined && (typeof loop.itemAs !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(loop.itemAs))) || (loop.indexAs !== undefined && (typeof loop.indexAs !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(loop.indexAs))) || (loop.maxIterations !== undefined && (!Number.isInteger(loop.maxIterations) || loop.maxIterations < 1 || loop.maxIterations > 100)))) return { error: "Invalid loop configuration.", validationIssues: [{ path: `registrySteps.${steps.length}.loop`, code: "invalid_loop_configuration" }] };
    if (loop && !steps.some((item) => item.id === loop.sourceStepId)) return { error: "Loop source must be an earlier step.", validationIssues: [{ path: `registrySteps.${steps.length}.loop.sourceStepId`, code: "loop_source_must_be_earlier" }] };
    const predicates = branchPaths?.flat() ?? (branch ? [branch] : []);
    for (const predicate of predicates) {
      const sourceStep = steps.find((item) => item.id === predicate.fromStepId);
      if (!sourceStep || !["if", "switch"].includes(sourceStep.nodeId)) return { error: "Branch source must be an earlier IF or Switch step.", validationIssues: [{ path: `registrySteps.${steps.length}.branch`, code: "branch_source_must_be_earlier_if_or_switch" }] };
    }
    const operation = findOperation(step.nodeId, step.operationId, step.kind);
    if (!operation) return { error: "Unknown registry operation: " + step.nodeId + "." + step.operationId + ".", validationIssues: [{ path: `registrySteps.${steps.length}.operationId`, code: "unknown_registry_operation" }] };
    const earlierStepIds = new Set(steps.map((item) => item.id));
    if (!validateVariableReferences(step.input, earlierStepIds)) {
      invalidVariableReference = true;
      invalidStepIds.push(step.id as string);
      if (validationIssues.length < 8) {
        validationIssues.push({
          path: `registrySteps.${steps.length}.input`,
          code: "invalid_variable_reference",
        });
      }
      steps.push({
        id: step.id as string,
        nodeId: step.nodeId,
        operationId: step.operationId,
        kind: step.kind,
        input: step.input as Record<string, unknown>,
        ...(typeof connectionId === "string" ? { connectionId } : {}),
        ...(branch ? { branch } : {}),
        ...(branchPaths ? { branchPaths } : {}),
        ...(loop ? { loop } : {}),
      });
      seen.add(step.id as string);
      continue;
    }

    const parsed = operation.inputSchema.safeParse(step.input);
    let validatedInput: unknown;
    if (parsed.success) {
      validatedInput = parsed.data;
    } else {
      // Validate variable templates against the expected field types without
      // replacing the original expressions persisted for runtime resolution.
      const schema = operation.inputSchema.toJSONSchema();
      const templateInput = substituteVariableValues(step.input, schema);
      const templateParsed = operation.inputSchema.safeParse(templateInput);
      if (templateParsed.success && JSON.stringify(step.input).includes("{{")) {
        validatedInput = step.input;
      } else {
        invalidStepIds.push(step.id as string);
        const issues = templateParsed.success ? parsed.error.issues : templateParsed.error.issues;
        for (const issue of issues.slice(0, Math.max(1, 8 - validationIssues.length))) {
          validationIssues.push({
            path: `registrySteps.${steps.length}.input.${issue.path.map(String).join(".")}`.replace(/\\.$/, ""),
            code: issue.code,
          });
        }
        // Keep a structural placeholder only for earlier-step branch/loop checks.
        // The caller receives no accepted steps while validation issues remain.
        steps.push({
          id: step.id as string,
          nodeId: step.nodeId,
          operationId: step.operationId,
          kind: step.kind,
          input: step.input as Record<string, unknown>,
          ...(typeof connectionId === "string" ? { connectionId } : {}),
          ...(branch ? { branch } : {}),
          ...(branchPaths ? { branchPaths } : {}),
          ...(loop ? { loop } : {}),
        });
        seen.add(step.id as string);
        continue;
      }
    }
    steps.push({
      id: step.id,
      nodeId: step.nodeId,
      operationId: step.operationId,
      kind: step.kind,
      input: validatedInput as Record<string, unknown>,
      ...(typeof connectionId === "string" ? { connectionId } : {}),
      ...(branch ? { branch } : {}),
      ...(branchPaths ? { branchPaths } : {}),
      ...(loop ? { loop } : {}),
    });
    seen.add(step.id as string);
  }
  if (invalidStepIds.length) {
    return {
      error: invalidVariableReference
        ? "Invalid or unresolved variable reference in registered workflow steps."
        : "Invalid input for registered workflow steps.",
      invalidStepIds,
      validationIssues,
    };
  }
  if (steps[0].kind !== "trigger" || steps.filter((step) => step.kind === "trigger").length !== 1) {
    return { error: "A registry workflow must contain exactly one trigger as its first step.", validationIssues: [{ path: "registrySteps", code: "exactly_one_trigger_must_be_first" }] };
  }
  return { steps };
}
