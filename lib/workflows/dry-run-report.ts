import { findOperation } from "../../nodes/registry";
import type { RegisteredStepResult, RegisteredWorkflowStep } from "../../nodes/workflow-runner";

export type DryRunStepReport = {
  stepId: string;
  position: number;
  type: "trigger" | "action" | "condition";
  title: string;
  status: "simulated" | "skipped" | "failed";
  message: string;
  conditionMatched?: boolean;
};

export type DryRunExecutionReport = {
  mode: "dry_run";
  status: "succeeded" | "failed";
  sideEffectsPerformed: false;
  steps: DryRunStepReport[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stepTitle(step: RegisteredWorkflowStep): string {
  if (step.nodeId === "if" || step.nodeId === "switch") return "Evaluate condition";
  const operation = findOperation(step.nodeId, step.operationId, step.kind);
  if (operation?.name) return operation.name;
  return step.kind === "trigger" ? "Start trigger" : "Run action";
}

/** Convert internal registry runner output into a concise, user-readable dry-run report. */
export function buildDryRunExecutionReport(
  definitionSteps: RegisteredWorkflowStep[],
  execution: { status: "succeeded" | "failed" | "waiting"; steps: RegisteredStepResult[] },
): DryRunExecutionReport {
  const stepsById = new Map(definitionSteps.map((step) => [step.id, step]));
  return {
    mode: "dry_run",
    status: execution.status === "succeeded" ? "succeeded" : "failed",
    sideEffectsPerformed: false,
    steps: execution.steps.map((step, index) => {
      const definitionStep = stepsById.get(step.stepId);
      if (!definitionStep) throw new Error("Dry-run result references an unknown workflow step.");
      const output = isRecord(step.output) ? step.output : {};
      const type = definitionStep.nodeId === "if" || definitionStep.nodeId === "switch"
        ? "condition" as const
        : definitionStep.kind;
      const status = step.status === "succeeded" ? "simulated" as const : step.status;
      return {
        stepId: step.stepId,
        position: index + 1,
        type,
        title: stepTitle(definitionStep),
        status,
        message: step.status === "skipped"
          ? "This branch was not selected."
          : step.status === "failed"
            ? step.error || "This step failed."
            : type === "condition"
              ? "Condition evaluated without executing external actions."
              : "Action simulated; no external action was executed.",
        ...(type === "condition" && typeof output.route === "string"
          ? { conditionMatched: output.route === "true" }
          : {}),
      };
    }),
  };
}
