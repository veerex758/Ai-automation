import type { z } from "zod";
import type { AITask, AIProviderId } from "@/lib/ai/types";

export type AuthConfig =
  | { type: "none" }
  | { type: "oauth2"; scopes: string[]; refresh: "managed" | "manual" }
  | { type: "apiKey"; credentialKey: string }
  | { type: "connectionString"; credentialKey: string };

export type NodeContext = {
  credentials: Readonly<Record<string, Readonly<Record<string, string>>>>;
  logger: { info(message: string, meta?: Record<string, unknown>): void; error(message: string, meta?: Record<string, unknown>): void };
  http: {
    request(args: { url: string; method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; headers?: Record<string, string>; body?: unknown; timeoutMs?: number; retries?: number }): Promise<{ status: number; body: unknown }>;
  };
  previousOutputs: Readonly<Record<string, unknown>>;
  /** Aborted when the durable worker loses its lease. */
  signal?: AbortSignal;
  /** Stable per-job/per-step provider key used only by adapters that support idempotent writes. */
  idempotencyKey?: string;
  /** Derives a stable provider key from a persisted checkpoint step ID. */
  getIdempotencyKey?: (stepId: string) => string;
  /** Worker-side authorization hook, called immediately before every live provider handler. */
  authorizeOperation?: (args: { nodeId: string; operationId: string; kind: "trigger" | "action" }) => Promise<void>;
  /** Resolve the exact workspace connection selected on this workflow step. Never resolves credentials in the browser. */
  resolveStepCredentials?: (args: { nodeId: string; operationId: string; kind: "trigger" | "action"; connectionId?: string }) => Promise<void>;
  webhook?: { verified: boolean };
  /** Shared atomic rate-limit backend. Missing backend fails closed. */
  rateLimit?: { consume(args: { key: string; limit: number; windowMs: number }): Promise<{ allowed: boolean; remaining: number; retryAfterMs: number }> };
  /** Current durable workflow step ID, supplied by the checkpoint-aware runner. */
  workflowStepId?: string;
  /** Workspace-routed AI generation; callers choose a task, never a provider or model. */
  ai?: {
    generateText(args: {
      task: AITask;
      prompt: string;
      system?: string;
      maxOutputTokens?: number;
      temperature?: number;
      operationId?: string;
    }): Promise<{
      text: string;
      provider: AIProviderId;
      model: string;
      inputTokens: number;
      outputTokens: number;
      fallbackUsed: boolean;
    }>;
  };
  /** Creates or reuses a human decision bound to the active durable job and step. */
  workflowDecisions?: {
    request(args: { stepId: string; title: string; description?: string; expiresInSeconds: number }): Promise<{
      decisionId: string;
      status: "pending" | "approved" | "rejected" | "expired" | "invalidated";
      expiresAt: string;
    }>;
  };
};

export type NodeOperation<I extends z.ZodTypeAny = z.ZodTypeAny, O extends z.ZodTypeAny = z.ZodTypeAny> = {
  id: string;
  name: string;
  description: string;
  inputSchema: I;
  outputSchema: O;
  run(ctx: NodeContext, input: z.infer<I>): Promise<z.infer<O>>;
};

export type NodeDefinition = {
  id: string;
  name: string;
  icon: string;
  category: "triggers" | "ai" | "communication" | "data" | "developer";
  version: number;
  auth: AuthConfig;
  triggers: NodeOperation[];
  actions: NodeOperation[];
};
