import { z } from "zod";
import type { NodeDefinition } from "./types";

const requestInput = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(500).optional(),
  expiresInMinutes: z.number().int().min(1).max(10080).default(1440),
}).strict();

const requestOutput = z.object({
  decisionId: z.string().uuid(),
  status: z.enum(["pending", "approved", "rejected", "expired", "invalidated"]),
  expiresAt: z.string().datetime({ offset: true }),
  resumeAt: z.string().datetime({ offset: true }),
}).strict();

/**
 * A durable run-level approval gate. It records a decision and returns a waiting
 * result; the worker pauses the existing execution job. It never sends a message,
 * changes a business record, or activates a separate queue.
 */
export const approvalNode: NodeDefinition = {
  id: "approval",
  name: "Human approval",
  icon: "user-check",
  category: "developer",
  version: 1,
  auth: { type: "none" },
  triggers: [],
  actions: [{
    id: "request",
    name: "Request human approval",
    description: "Pauses this workflow run until an authorized workspace member approves or rejects the request. The existing durable execution job resumes from its saved checkpoint. Rejection or expiry stops downstream actions.",
    inputSchema: requestInput,
    outputSchema: requestOutput,
    async run(ctx, raw) {
      const input = requestInput.parse(raw);
      if (!ctx.workflowStepId || !ctx.workflowDecisions) {
        throw new Error("WORKFLOW_DECISION_CONTEXT_UNAVAILABLE");
      }
      const decision = await ctx.workflowDecisions.request({
        stepId: ctx.workflowStepId,
        title: input.title,
        ...(input.description ? { description: input.description } : {}),
        expiresInSeconds: input.expiresInMinutes * 60,
      });
      const expiresAt = new Date(decision.expiresAt);
      if (!Number.isFinite(expiresAt.getTime())) throw new Error("WORKFLOW_DECISION_RESPONSE_INVALID");
      // Keep the job unavailable until after expiry. The worker's pre-claim
      // expiry sweep updates the checkpoint and wakes this same job atomically.
      const resumeAt = new Date(expiresAt.getTime() + 60_000).toISOString();
      return requestOutput.parse({
        decisionId: decision.decisionId,
        status: decision.status,
        expiresAt: expiresAt.toISOString(),
        resumeAt,
      });
    },
  }],
};
