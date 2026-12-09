import { findOperation } from "./registry";
import type { NodeContext } from "./types";

export type RegisteredWorkflowStep = {
  id: string;
  nodeId: string;
  operationId: string;
  kind: "trigger" | "action";
  input: unknown;
  /** Metadata-only ID of a connection owned by this workflow's workspace. */
  connectionId?: string;
  branch?: { fromStepId: string; route: string };
  /** OR across paths; predicates inside each path are ANDed. */
  branchPaths?: Array<Array<{ fromStepId: string; route: string }>>;
  loop?: { sourceStepId: string; itemAs?: string; indexAs?: string; maxIterations?: number };
};

export type RegisteredStepResult = {
  stepId: string;
  status: "simulated" | "succeeded" | "failed" | "skipped";
  output?: unknown;
  error?: string;
};

function resolveReferences(value: unknown, outputs: Readonly<Record<string, unknown>>, dryRun = false, allowMissing = false): unknown {
  const resolvePath = (path: string): unknown => {
    const [stepId, ...parts] = path.split(".");
    if (["__proto__", "prototype", "constructor"].includes(stepId) || parts.some((part) => ["__proto__", "prototype", "constructor"].includes(part))) {
      if (dryRun) return "[dry-run reference: " + path + "]";
      throw new Error("WORKFLOW_REFERENCE_NOT_FOUND");
    }
    let current: unknown = outputs[stepId];
    for (const part of parts) {
      if (!current || typeof current !== "object" || Array.isArray(current) || !Object.prototype.hasOwnProperty.call(current, part)) {
        if (dryRun) return "[dry-run reference: " + path + "]";
        if (allowMissing) return undefined;
        throw new Error("WORKFLOW_REFERENCE_NOT_FOUND");
      }
      current = (current as Record<string, unknown>)[part];
    }
    if (current === null || current === undefined) {
      if (dryRun) return "[dry-run reference: " + path + "]";
      if (allowMissing) return undefined;
      throw new Error("WORKFLOW_REFERENCE_NOT_FOUND");
    }
    return current;
  };
  if (typeof value === "string") {
    const exact = value.match(/^\{\{([a-zA-Z0-9_-]{1,64}(?:\.[a-zA-Z0-9_-]{1,64})*)\}\}$/);
    if (exact) return resolvePath(exact[1]);
    return value.replace(/\{\{([a-zA-Z0-9_-]{1,64}(?:\.[a-zA-Z0-9_-]{1,64})*)\}\}/g, (_match, path: string) => {
      const current = resolvePath(path);
      return typeof current === "string" ? current : JSON.stringify(current);
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveReferences(item, outputs, dryRun, allowMissing));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveReferences(item, outputs, dryRun, allowMissing)]));
  }
  return value;
}

/**
 * Executes a sequence of registry operations. Dry-run validates each operation's
 * existence and input schema but never calls provider code or makes network requests.
 */
export async function executeRegisteredWorkflow(args: {
  steps: RegisteredWorkflowStep[];
  context: Omit<NodeContext, "previousOutputs">;
  dryRun: boolean;
  initialOutputs?: Record<string, unknown>;
  completedStepIds?: string[];
  onStepStart?: (step: RegisteredWorkflowStep, position: number, input: unknown) => Promise<void>;
  onStepComplete?: (step: RegisteredWorkflowStep, position: number, result: RegisteredStepResult) => Promise<void>;
  onWorkflowError?: (event: { code: string; message: string; stepId: string; workflowRunId?: string }) => Promise<void>;
}): Promise<{ status: "succeeded" | "failed" | "waiting"; steps: RegisteredStepResult[]; outputs: Record<string, unknown>; resumeAt?: string }> {
  const outputs: Record<string, unknown> = { ...(args.initialOutputs ?? {}) };
  const completedStepIds = new Set(args.completedStepIds ?? []);
  const results: RegisteredStepResult[] = [];
  const seen = new Set<string>();
  const loopOutputs = new Map<string, unknown[]>();
  let checkpointPosition = 0;
  let loopExecutionCount = 0;

  for (const step of args.steps) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(step.id) || seen.has(step.id)) {
      results.push({ stepId: step.id, status: "failed", error: "INVALID_STEP_ID" });
      for (const remaining of args.steps.slice(results.length)) results.push({ stepId: remaining.id, status: "skipped", error: "PREVIOUS_STEP_FAILED" });
      return { status: "failed", steps: results, outputs };
    }
    seen.add(step.id);
    if (completedStepIds.has(step.id)) {
      if (Array.isArray(outputs[step.id])) loopOutputs.set(step.id, outputs[step.id] as unknown[]);
      if (step.nodeId === "approval" && step.operationId === "request") {
        const decision = outputs[step.id] && typeof outputs[step.id] === "object" && !Array.isArray(outputs[step.id])
          ? outputs[step.id] as Record<string, unknown> : {};
        const status = decision.status;
        if (status === "pending") {
          const storedResumeAt = typeof decision.resumeAt === "string" ? Date.parse(decision.resumeAt) : NaN;
          const resumeAt = new Date(Number.isFinite(storedResumeAt) && storedResumeAt > Date.now()
            ? storedResumeAt : Date.now() + 60_000).toISOString();
          results.push({ stepId: step.id, status: "succeeded", output: outputs[step.id] });
          return { status: "waiting", steps: results, outputs, resumeAt };
        }
        if (status !== "approved") {
          const code = status === "rejected" ? "WORKFLOW_APPROVAL_REJECTED"
            : status === "expired" ? "WORKFLOW_APPROVAL_EXPIRED"
              : "WORKFLOW_APPROVAL_INVALIDATED";
          results.push({ stepId: step.id, status: "failed", output: outputs[step.id], error: code });
          for (const remaining of args.steps.slice(results.length)) results.push({ stepId: remaining.id, status: "skipped", error: "PREVIOUS_STEP_FAILED" });
          try { await args.onWorkflowError?.({ code, message: code, stepId: step.id }); } catch { /* preserve fail-closed execution state */ }
          return { status: "failed", steps: results, outputs };
        }
      }
      results.push({ stepId: step.id, status: "succeeded", output: outputs[step.id] });
      continue;
    }
    const branchPaths = step.branchPaths ?? (step.branch ? [[step.branch]] : undefined);
    if (branchPaths) {
      const selected = branchPaths.some((path) => path.every((predicate) => {
        const source = outputs[predicate.fromStepId];
        return Boolean(source && typeof source === "object" &&
          Object.prototype.hasOwnProperty.call(source, "route") &&
          (source as Record<string, unknown>).route === predicate.route);
      }));
      if (!selected) {
        const skipped: RegisteredStepResult = { stepId: step.id, status: "skipped", error: "BRANCH_NOT_SELECTED" };
        await args.onStepComplete?.(step, ++checkpointPosition, skipped);
        results.push(skipped);
        continue;
      }
    }
    const operation = findOperation(step.nodeId, step.operationId, step.kind);
    if (!operation) {
      results.push({ stepId: step.id, status: "failed", error: "NODE_OPERATION_NOT_FOUND" });
      for (const remaining of args.steps.slice(results.length)) results.push({ stepId: remaining.id, status: "skipped", error: "PREVIOUS_STEP_FAILED" });
      return { status: "failed", steps: results, outputs };
    }

    try {
      const executeOnce = async (scope: Record<string, unknown>, iteration?: number) => {
        const localOutputs = { ...outputs, ...scope };
        const allowMissing: boolean = Boolean(step.nodeId === "if" && step.operationId === "evaluate" && step.input && typeof step.input === "object" && ["exists", "is_empty"].includes(String((step.input as Record<string, unknown>).operator)));
        const input = resolveReferences(step.input, localOutputs, args.dryRun, allowMissing);
        const validatedInput = operation.inputSchema.parse(input);
        const checkpointStep = iteration === undefined ? step : { ...step, id: step.id + "__loop_" + (iteration + 1) };
        const position = ++checkpointPosition;
        await args.onStepStart?.(checkpointStep, position, validatedInput);
        if (args.dryRun) {
          // Manual trigger input is inert data, so evaluate it in dry-run to
          // validate downstream references against the saved request. Switch /
          // Route is also deterministic; provider and other action code is never called.
          if ((step.kind === "trigger" && step.nodeId === "manual" && step.operationId === "start") ||
              (step.nodeId === "switch" && step.operationId === "select_route") ||
              (step.nodeId === "if" && step.operationId === "evaluate")) {
            const output = operation.outputSchema.parse(await operation.run({ ...args.context, previousOutputs: localOutputs }, validatedInput));
            await args.onStepComplete?.(checkpointStep, position, { stepId: checkpointStep.id, status: "simulated", output });
            return { simulated: true as const, output };
          }
          await args.onStepComplete?.(checkpointStep, position, { stepId: checkpointStep.id, status: "simulated" });
          return { simulated: true as const };
        }
        await args.context.authorizeOperation?.({ nodeId: step.nodeId, operationId: step.operationId, kind: step.kind });
// Credentials are looked up immediately before each operation so two
        // nodes using the same provider may safely select different accounts.
        await args.context.resolveStepCredentials?.({
          nodeId: step.nodeId,
          operationId: step.operationId,
          kind: step.kind,
          ...(step.connectionId ? { connectionId: step.connectionId } : {}),
        });
        const output = await operation.run({
          ...args.context,
          previousOutputs: localOutputs,
          workflowStepId: checkpointStep.id,
          idempotencyKey: args.context.getIdempotencyKey?.(checkpointStep.id),
        }, validatedInput);
        const parsed = operation.outputSchema.parse(output);
        await args.onStepComplete?.(checkpointStep, position, { stepId: checkpointStep.id, status: "succeeded", output: parsed });
        return { simulated: false as const, output: parsed };
      };
      if (step.loop) {
        const source = outputs[step.loop.sourceStepId];
        const items = Array.isArray(source) ? source : source && typeof source === "object" && Array.isArray((source as Record<string, unknown>).batches) ? (source as { batches: unknown[] }).batches : source && typeof source === "object" && Array.isArray((source as Record<string, unknown>).items) ? (source as { items: unknown[] }).items : source && typeof source === "object" && (source as Record<string, unknown>).data && typeof (source as Record<string, unknown>).data === "object" && Array.isArray(((source as { data: Record<string, unknown> }).data).items) ? ((source as { data: { items: unknown[] } }).data.items) : null;
        if (!items) throw new Error("WORKFLOW_LOOP_SOURCE_NOT_ARRAY");
        const max = Math.min(100, Math.max(1, step.loop.maxIterations ?? 100));
        if (items.length > max) throw new Error("WORKFLOW_LOOP_LIMIT_EXCEEDED");
        const aggregate: unknown[] = [];
        for (let index = 0; index < items.length; index++) {
          const iterationContext: Record<string, unknown> = { ...outputs };
          for (const [priorStepId, priorItems] of loopOutputs) if (priorItems.length > index) iterationContext[priorStepId] = priorItems[index];
          loopExecutionCount++;
          if (loopExecutionCount > 500) throw new Error("WORKFLOW_LOOP_EXECUTION_BUDGET_EXCEEDED");
          const scope = { ...iterationContext, [step.loop.itemAs ?? "loop_item"]: items[index], [step.loop.indexAs ?? "loop_index"]: index };
          const iterationCheckpointId = step.id + "__loop_" + (index + 1);
          if (!args.dryRun && completedStepIds.has(iterationCheckpointId)) {
            aggregate.push(outputs[iterationCheckpointId]);
            continue;
          }
          const iteration = await executeOnce(scope, index);
          if (!iteration.simulated) {
            outputs[iterationCheckpointId] = iteration.output;
            aggregate.push(iteration.output);
          }
        }
        outputs[step.id] = args.dryRun ? { iterations: items.length, simulated: true } : aggregate;
        if (!args.dryRun) loopOutputs.set(step.id, aggregate);
        const loopCompleted: RegisteredStepResult = { stepId: step.id, status: args.dryRun ? "simulated" : "succeeded", output: outputs[step.id] };
        if (!args.dryRun) await args.onStepComplete?.(step, ++checkpointPosition, loopCompleted);
        results.push(loopCompleted);
        continue;
      }
      const once = await executeOnce({});
      if (once.simulated) {
        if ("output" in once) {
          outputs[step.id] = once.output;
          results.push({ stepId: step.id, status: "simulated", output: once.output });
        } else {
          results.push({ stepId: step.id, status: "simulated" });
        }
        continue;
      }
      outputs[step.id] = once.output;
      results.push({ stepId: step.id, status: "succeeded", output: outputs[step.id] });
      if (step.nodeId === "wait" && step.operationId === "delay" && once.output && typeof once.output === "object" && typeof (once.output as Record<string, unknown>).resumeAt === "string") {
        return { status: "waiting", steps: results, outputs, resumeAt: (once.output as Record<string, unknown>).resumeAt as string };
      }
      if (step.nodeId === "approval" && step.operationId === "request" && once.output && typeof once.output === "object") {
        const status = (once.output as Record<string, unknown>).status;
        if (status === "pending") {
          return { status: "waiting", steps: results, outputs, resumeAt: (once.output as Record<string, unknown>).resumeAt as string };
        }
        if (status !== "approved") {
          const code = status === "rejected" ? "WORKFLOW_APPROVAL_REJECTED"
            : status === "expired" ? "WORKFLOW_APPROVAL_EXPIRED"
              : "WORKFLOW_APPROVAL_INVALIDATED";
          results[results.length - 1] = { stepId: step.id, status: "failed", output: once.output, error: code };
          for (const remaining of args.steps.slice(results.length)) results.push({ stepId: remaining.id, status: "skipped", error: "PREVIOUS_STEP_FAILED" });
          try { await args.onWorkflowError?.({ code, message: code, stepId: step.id }); } catch { /* preserve fail-closed execution state */ }
          return { status: "failed", steps: results, outputs };
        }
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : "NODE_EXECUTION_FAILED";
      try { await args.onWorkflowError?.({ code: /^[A-Z0-9_]{1,64}$/.test(code) ? code : "NODE_EXECUTION_FAILED", message: code.slice(0, 2000), stepId: step.id }); } catch { /* error reporting must not mask the original workflow failure */ }
      results.push({ stepId: step.id, status: "failed", error: code });
      for (const remaining of args.steps.slice(results.length)) results.push({ stepId: remaining.id, status: "skipped", error: "PREVIOUS_STEP_FAILED" });
      return { status: "failed", steps: results, outputs };
    }
  }

  return { status: "succeeded", steps: results, outputs };
}
