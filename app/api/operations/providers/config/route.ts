import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getAIProviderManagerAccess } from "@/lib/ai/provider-admin";
import { buildWorkspaceAIProviderEnvironment, getWorkspaceAIProviderCredentials } from "@/lib/ai/workspace-provider-credentials";
import {
  AI_PROVIDER_IDS,
  getWorkspaceAIProviderSettings,
  type ManagedAIProviderId,
  type WorkspaceAIProviderSettings,
} from "@/lib/ai/provider-settings";
import { createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { SupabaseAIModelQualityStore } from "@/lib/ai/quality/store";
import {
  AI_QUALITY_BENCHMARK_VERSION,
  AI_QUALITY_THRESHOLDS,
  assessAIModelQualification,
} from "@/lib/ai/quality/policy";
import { getAIQualityDatasetSha256 } from "@/lib/ai/quality/benchmark-dataset";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };

const modelFor = (provider: ManagedAIProviderId) => provider === "gemini"
  ? (process.env.GEMINI_AI_MODEL || "gemini-3.8-flash").trim()
  : provider === "groq"
    ? (process.env.GROQ_AI_MODEL || "openai/gpt-oss-120b").trim()
    : (process.env.CLOUDFLARE_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast").trim();

const qualificationModelsFor = (provider: ManagedAIProviderId): string[] => {
  const models = provider === "gemini"
    ? [modelFor("gemini"), (process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite").trim()]
    : [modelFor(provider)];
  return [...new Set(models.filter((model) => /^[a-zA-Z0-9._:/-]{1,100}$/.test(model)))];
};

const requiredEnv: Record<ManagedAIProviderId, string[]> = {
  gemini: ["GEMINI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cloudflare: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
};

function failureDescription(code: string | undefined, statusCode: number | null): string | null {
  if (code === "AI_PROVIDER_AUTH_ERROR" || statusCode === 401 || statusCode === 403) return "The provider rejected the configured credentials. Check the workspace key or Rexnora-managed key, account and required permissions.";
  if (code === "AI_RATE_LIMITED" || statusCode === 429) return "The provider rate-limited recent requests. Check its quota and retry window.";
  if (code === "AI_PROVIDER_OVERLOADED" || statusCode === 503) return "The provider reported temporary overload.";
  if (code === "AI_TIMEOUT" || statusCode === 408 || statusCode === 504) return "The provider did not respond before the request deadline.";
  if (code === "AI_PROVIDER_UNAVAILABLE" || code === "AI_NETWORK_ERROR") return "The deployment could not reach the provider endpoint. Check network and endpoint settings.";
  if (code === "AI_INVALID_REQUEST" || statusCode === 400 || statusCode === 404 || statusCode === 422) return "The provider rejected the model or endpoint configuration.";
  if (code === "AI_PROVIDER_ERROR" || (statusCode !== null && statusCode >= 500)) return "The provider returned a server error.";
  return null;
}

function currentQualification(
  rows: Awaited<ReturnType<SupabaseAIModelQualityStore["listEligibleModels"]>>,
  provider: ManagedAIProviderId,
  model: string,
): { qualified: boolean; evaluatedAt: string | null; reasons: string[] } {
  const row = rows.find((candidate) => candidate.provider === provider &&
    candidate.model === model && candidate.task === "workflow_generation");
  if (!row) return { qualified: false, evaluatedAt: null, reasons: ["No passing workflow-generation benchmark is recorded for this model."] };
  const expectedDataset = getAIQualityDatasetSha256("workflow_generation");
  const age = Date.now() - Date.parse(row.evaluatedAt);
  if (row.benchmarkVersion !== AI_QUALITY_BENCHMARK_VERSION || row.datasetSha256 !== expectedDataset) {
    return { qualified: false, evaluatedAt: row.evaluatedAt, reasons: ["The benchmark version or dataset has changed; this model must be benchmarked again."] };
  }
  if (!Number.isFinite(age) || age < -5 * 60_000 || age > 30 * 24 * 60 * 60_000) {
    return { qualified: false, evaluatedAt: row.evaluatedAt, reasons: ["The benchmark qualification is older than 30 days or has an invalid timestamp."] };
  }
  const assessment = assessAIModelQualification(
    "workflow_generation", row.metrics, row.sampleCount, row.recoverySampleCount,
    AI_QUALITY_THRESHOLDS.workflow_generation,
  );
  return { qualified: assessment.eligible, evaluatedAt: row.evaluatedAt, reasons: assessment.reasons };
}

async function providerSnapshot(settings: WorkspaceAIProviderSettings, workspaceId: string) {
  const credentialSet = await getWorkspaceAIProviderCredentials(workspaceId);
  const env = buildWorkspaceAIProviderEnvironment(process.env, settings.billingMode, credentialSet);
  const registry = createDefaultAIProviderRegistry(env);
  const circuitScopeKey = settings.billingMode === "byok" ? workspaceId : "platform";
  const circuitPromise = createAdminClient().rpc("get_ai_provider_circuit_health", { p_scope_key: circuitScopeKey });
  let circuits: Array<Record<string, unknown>> = [];
  let circuitError = false;
  try {
    const result = await circuitPromise;
    if (result.error) circuitError = true;
    else circuits = Array.isArray(result.data) ? result.data as Array<Record<string, unknown>> : [];
  } catch {
    circuitError = true;
  }

  let qualifications: Awaited<ReturnType<SupabaseAIModelQualityStore["listEligibleModels"]>> = [];
  let qualificationStoreError = false;
  try {
    qualifications = await new SupabaseAIModelQualityStore().listEligibleModels("workflow_generation", AI_QUALITY_BENCHMARK_VERSION);
  } catch {
    qualificationStoreError = true;
  }

  const strictPrimary = process.env.AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION === "true";
  return AI_PROVIDER_IDS.map((id) => {
    const adapter = registry.get(id)!;
    const model = modelFor(id);
    const keyStatus = credentialSet.status[id];
    const missingCredentials = settings.billingMode === "byok"
      ? (!keyStatus.saved ? ["Workspace API credential"] : !keyStatus.verified ? ["Successful connection test"] : [])
      : requiredEnv[id].filter((key) => {
          const value = process.env[key];
          if (key === "CLOUDFLARE_ACCOUNT_ID") return !value || !/^[a-f0-9]{32}$/i.test(value.trim());
          return !value || !value.trim();
        });
    const configured = settings.billingMode === "byok"
      ? keyStatus.saved && keyStatus.verified && adapter.isConfigured()
      : adapter.isConfigured() && missingCredentials.length === 0;
    const circuit = circuits.find((row) => row.provider === id);
    const circuitState = circuitError ? "unknown"
      : circuit?.state === "open" || circuit?.state === "half_open" ? String(circuit.state) : "closed";
    const qualified = currentQualification(qualifications, id, model);
    const reasons: string[] = [];
    if (!configured) reasons.push(settings.billingMode === "byok"
      ? (keyStatus.error || (keyStatus.saved ? "The workspace key is saved but has not passed a connection test." : "No verified workspace API key is configured for this provider."))
      : "Missing or invalid Rexnora-managed configuration: " + missingCredentials.join(", ") + ".");
    if (circuitError) reasons.push("Shared provider-circuit status could not be read; the gateway fails closed if circuit storage is unavailable.");
    if (circuitState === "open") {
      const until = typeof circuit?.open_until === "string" ? circuit.open_until : null;
      const statusCode = typeof circuit?.last_status_code === "number" && Number.isFinite(circuit.last_status_code)
        ? circuit.last_status_code : null;
      reasons.push("The provider circuit is open" +
        (statusCode !== null ? " after HTTP " + statusCode : "") +
        (until ? " until " + new Date(until).toISOString() : "") + ".");
    } else if (circuitState === "half_open") {
      reasons.push("The provider is in recovery-probe state; normal traffic may remain temporarily blocked.");
    }
    if (settings.autoFallbackEnabled && id !== settings.primaryProvider && !qualified.qualified) {
      reasons.push(qualificationStoreError
        ? "The benchmark store is unavailable, so this provider is excluded from automatic fallback."
        : qualified.reasons[0] + " It cannot be used as an automatic fallback until it qualifies.");
    }
    if (strictPrimary && id === settings.primaryProvider && !qualified.qualified) {
      reasons.push("Strict primary qualification is enabled and this model has no current passing benchmark.");
    }
    const circuitStatusCode = typeof circuit?.last_status_code === "number" && Number.isFinite(circuit.last_status_code)
      ? circuit.last_status_code : null;
    const circuitFailure = failureDescription(undefined, circuitStatusCode);
    if (circuitFailure && (circuitState === "open" || circuitState === "half_open")) reasons.push(circuitFailure);
    return {
      id,
      name: id === "cloudflare" ? "Cloudflare Workers AI" : id === "groq" ? "Groq" : "Gemini",
      model,
      qualificationModels: qualificationModelsFor(id),
      configured,
      configurationStatus: !configured
        ? (settings.billingMode === "byok" && (keyStatus.saved || keyStatus.connectionId || keyStatus.error) ? "unavailable" : "unconfigured")
        : (circuitError || circuitState === "open" || circuitState === "half_open" ? "unavailable" : "configured"),
      credentialSource: settings.billingMode === "byok" ? "workspace" : "rexnora",
      keySaved: keyStatus.saved,
      keyVerified: keyStatus.verified,
      keyConnectionId: keyStatus.connectionId,
      credentialError: keyStatus.error,
      missingCredentials,
      capabilities: adapter.capabilities,
      circuitState,
      circuitOpenUntil: typeof circuit?.open_until === "string" ? circuit.open_until : null,
      lastStatusCode: circuitStatusCode,
      recentAttempts: Number(circuit?.recent_attempts || 0),
      recentFailures: Number(circuit?.recent_failures || 0),
      recentFailureRate: Number(circuit?.recent_failure_rate || 0),
      fallbackQualified: qualificationStoreError ? null : qualified.qualified,
      qualificationEvaluatedAt: qualified.evaluatedAt,
      qualificationReasons: qualificationStoreError ? ["The benchmark qualification store is currently unavailable."] : qualified.reasons,
      reasons,
    };
  });
}

export async function GET() {
  try {
    const access = await getAIProviderManagerAccess();
    if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status, headers });
    const settings = await getWorkspaceAIProviderSettings(access.workspace.id);
    const providers = await providerSnapshot(settings, access.workspace.id);
    return NextResponse.json({
      settings,
      providers,
      strictPrimaryQualification: process.env.AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION === "true",
    }, { headers });
  } catch {
    return NextResponse.json({ error: "AI provider settings could not be loaded. Check the staging migration and server configuration." }, { status: 503, headers });
  }
}

export async function PUT(request: Request) {
  try {
    const access = await getAIProviderManagerAccess();
    if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status, headers });
    let body: unknown;
    try { body = await request.json(); } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400, headers });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid provider settings." }, { status: 400, headers });
    }
    const input = body as Record<string, unknown>;
    const primary = input.primaryProvider;
    const fallbackOrder = input.fallbackOrder;
    const autoFallbackEnabled = input.autoFallbackEnabled;
    const currentSettings = await getWorkspaceAIProviderSettings(access.workspace.id);
    const billingMode = input.billingMode === undefined
      ? currentSettings.billingMode
      : input.billingMode === "byok" ? "byok"
        : input.billingMode === "rexnora_credits" ? "rexnora_credits" : null;
    if (typeof primary !== "string" || !(AI_PROVIDER_IDS as readonly string[]).includes(primary) ||
        typeof autoFallbackEnabled !== "boolean" || billingMode === null || !Array.isArray(fallbackOrder) ||
        fallbackOrder.length !== 2 ||
        fallbackOrder.some((value) => typeof value !== "string" || !(AI_PROVIDER_IDS as readonly string[]).includes(value))) {
      return NextResponse.json({ error: "Choose a valid billing mode, primary provider, fallback toggle and fallback order." }, { status: 400, headers });
    }
    const id = primary as ManagedAIProviderId;
    const normalizedOrder = fallbackOrder as ManagedAIProviderId[];
    if (new Set(normalizedOrder).size !== 2 || normalizedOrder.includes(id) ||
        AI_PROVIDER_IDS.filter((provider) => provider !== id).some((provider) => !normalizedOrder.includes(provider))) {
      return NextResponse.json({ error: "Fallback order must contain each non-primary provider exactly once." }, { status: 400, headers });
    }
    if (currentSettings.primaryProvider !== id || currentSettings.billingMode !== billingMode) {
      const credentialSet = await getWorkspaceAIProviderCredentials(access.workspace.id);
      const env = buildWorkspaceAIProviderEnvironment(process.env, billingMode, credentialSet);
      const adapter = createDefaultAIProviderRegistry(env).get(id);
      const keyStatus = credentialSet.status[id];
      const missingCredentials = billingMode === "byok"
        ? (!keyStatus.saved ? ["Workspace API credential"] : !keyStatus.verified ? ["Successful connection test"] : [])
        : requiredEnv[id].filter((key) => {
            const value = process.env[key];
            if (key === "CLOUDFLARE_ACCOUNT_ID") return !value || !/^[a-f0-9]{32}$/i.test(value.trim());
            return !value || !value.trim();
          });
      if (!adapter?.isConfigured() || missingCredentials.length) {
        return NextResponse.json({
          error: id + " cannot be selected as primary: " + missingCredentials.join(", ") + " is required for " + billingMode + " mode.",
        }, { status: 409, headers });
      }
    }
    if ((currentSettings.primaryProvider !== id || currentSettings.billingMode !== billingMode) && process.env.AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION === "true") {
      const qualifications = await new SupabaseAIModelQualityStore().listEligibleModels("workflow_generation", AI_QUALITY_BENCHMARK_VERSION);
      const qualification = currentQualification(qualifications, id, modelFor(id));
      if (!qualification.qualified) {
        return NextResponse.json({
          error: id + " cannot be selected as primary while strict qualification is enabled: " + qualification.reasons.join(", "),
        }, { status: 409, headers });
      }
    }
    const { error } = await createAdminClient().from("workspace_ai_provider_settings").upsert({
      workspace_id: access.workspace.id,
      primary_provider: id,
      billing_mode: billingMode,
      auto_fallback_enabled: autoFallbackEnabled,
      fallback_order: normalizedOrder,
      updated_by: access.user.id,
      updated_at: new Date().toISOString(),
    }, { onConflict: "workspace_id" });
    if (error) throw error;
    const settings = await getWorkspaceAIProviderSettings(access.workspace.id);
    return NextResponse.json({ success: true, settings }, { headers });
  } catch {
    return NextResponse.json({ error: "Provider settings could not be saved. No provider credentials were changed." }, { status: 503, headers });
  }
}
