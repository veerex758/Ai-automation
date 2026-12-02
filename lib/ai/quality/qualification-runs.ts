import type { AIProviderId } from "../types";

export type QualificationRunRow = {
  id: string;
  workspace_id: string;
  provider: AIProviderId;
  model: string;
  benchmark_version: string;
  dataset_sha256: string;
  status: "queued" | "running" | "completed" | "failed";
  next_sample_index: number;
  recovery_count: number;
  observations: unknown[];
  recovery_results: unknown[];
  provider_failures: unknown[];
  prompt_budget_measurements: unknown[];
  next_allowed_at: string | null;
  lease_token?: string | null;
  lease_until?: string | null;
};

export class AIProviderQualificationRunStore {
  private async client() {
    const { createAdminClient } = await import("../../supabase/admin");
    return createAdminClient();
  }

  async create(input: {
    workspaceId: string;
    provider: AIProviderId;
    model: string;
    benchmarkVersion: string;
    datasetSha256: string;
  }): Promise<QualificationRunRow> {
    const client = await this.client();
    const { data, error } = await client.from("ai_provider_qualification_runs").insert({
      workspace_id: input.workspaceId,
      provider: input.provider,
      model: input.model,
      benchmark_version: input.benchmarkVersion,
      dataset_sha256: input.datasetSha256,
    }).select("*").single();
    if (error || !data) throw new Error("AI_QUALIFICATION_RUN_CREATE_FAILED");
    return data as QualificationRunRow;
  }

  async findActive(workspaceId: string, provider: AIProviderId): Promise<QualificationRunRow | null> {
    const client = await this.client();
    const now = new Date().toISOString();
    const { error: expiryError } = await client.from("ai_provider_qualification_runs")
      .update({ status: "failed", lease_token: null, lease_until: null, updated_at: now, completed_at: now })
      .eq("workspace_id", workspaceId)
      .eq("provider", provider)
      .in("status", ["queued", "running"])
      .lte("expires_at", now);
    if (expiryError) throw new Error("AI_QUALIFICATION_RUN_EXPIRY_CLEANUP_FAILED");

    const { data, error } = await client.from("ai_provider_qualification_runs")
      .select("*")
      .eq("workspace_id", workspaceId)
      .eq("provider", provider)
      .in("status", ["queued", "running"])
      .gt("expires_at", new Date().toISOString())
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw new Error("AI_QUALIFICATION_RUN_LOOKUP_FAILED");
    return data ? data as QualificationRunRow : null;
  }

  async claim(runId: string, workspaceId: string): Promise<QualificationRunRow | null> {
    const client = await this.client();
    const { data, error } = await client.rpc("claim_ai_provider_qualification_run", {
      p_run_id: runId,
      p_workspace_id: workspaceId,
      p_lease_seconds: 65,
    });
    if (error) throw new Error("AI_QUALIFICATION_RUN_CLAIM_FAILED");
    return data && typeof data === "object" ? data as QualificationRunRow : null;
  }

  async append(input: {
    runId: string;
    workspaceId: string;
    leaseToken: string;
    expectedSampleIndex: number;
    nextSampleIndex: number;
    recoveryCount: number;
    observations: unknown[];
    recoveryResults: unknown[];
    providerFailures: unknown[];
    promptBudgetMeasurements: unknown[];
    nextAllowedAt: string | null;
  }): Promise<QualificationRunRow> {
    const client = await this.client();
    const { data, error } = await client.rpc("append_ai_provider_qualification_batch", {
      p_run_id: input.runId,
      p_workspace_id: input.workspaceId,
      p_lease_token: input.leaseToken,
      p_expected_sample_index: input.expectedSampleIndex,
      p_next_sample_index: input.nextSampleIndex,
      p_recovery_count: input.recoveryCount,
      p_observations: input.observations,
      p_recovery_results: input.recoveryResults,
      p_provider_failures: input.providerFailures,
      p_prompt_budget_measurements: input.promptBudgetMeasurements,
      p_next_allowed_at: input.nextAllowedAt,
    });
    if (error || !data || typeof data !== "object") throw new Error("AI_QUALIFICATION_RUN_APPEND_FAILED");
    return data as QualificationRunRow;
  }
}
