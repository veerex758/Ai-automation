import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getAIProviderManagerAccess } from "@/lib/ai/provider-admin";
import { createAdminClient } from "@/lib/supabase/admin";
import { getWorkspaceAIProviderSettings } from "@/lib/ai/provider-settings";
import { buildWorkspaceAIProviderEnvironment, getWorkspaceAIProviderCredentials } from "@/lib/ai/workspace-provider-credentials";
import { createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { normalizeProviderError } from "@/lib/ai/errors";
import { SupabaseCircuitBreakerStore, type CircuitAdmission } from "@/lib/ai/circuit-breaker";
import { getAICircuitPolicy, isAIProviderAvailabilityFailure } from "@/lib/ai/gateway";
import { AI_PROVIDER_IDS, type ManagedAIProviderId } from "@/lib/ai/provider-settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;
const headers = { "Cache-Control": "private, no-store" };

function explain(code: string, status?: number): string {
  if (code === "AI_NOT_CONFIGURED") return "Required server-side credentials are missing.";
  if (code === "AI_PROVIDER_AUTH_ERROR" || status === 401 || status === 403) return "The provider rejected its credentials. Verify the API key, account ID and required permissions.";
  if (code === "AI_RATE_LIMITED" || status === 429) return "The provider rate-limited the test. Check quota and retry after the provider's limit resets.";
  if (code === "AI_PROVIDER_OVERLOADED" || status === 503) return "The provider is temporarily overloaded.";
  if (code === "AI_TIMEOUT" || status === 408 || status === 504) return "The provider did not respond within the 12-second test window.";
  if (code === "AI_PROVIDER_UNAVAILABLE" || code === "AI_NETWORK_ERROR") return "The deployment could not reach the provider. Check network and endpoint configuration.";
  if (code === "AI_INVALID_REQUEST" || status === 400 || status === 404 || status === 422) return "The provider rejected the configured model or endpoint.";
  if (code === "AI_INVALID_RESPONSE") return "The provider responded, but its response could not be read.";
  return "The provider test failed. Check its dashboard and the deployment's server-side configuration.";
}

export async function POST(request: Request) {
  const access = await getAIProviderManagerAccess();
  if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status, headers });
  let body: unknown;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400, headers });
  }
  const raw = body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>).provider : undefined;
  if (typeof raw !== "string" || !(AI_PROVIDER_IDS as readonly string[]).includes(raw)) {
    return NextResponse.json({ error: "Choose Gemini, Groq or Cloudflare." }, { status: 400, headers });
  }
  const provider = raw as ManagedAIProviderId;
  const settings = await getWorkspaceAIProviderSettings(access.workspace.id);
  const credentialSet = await getWorkspaceAIProviderCredentials(access.workspace.id, { includeUnverified: true });
  // Prefer a saved workspace credential for this test even while generation billing
  // remains on Rexnora credits. Never silently test a different key than the user saved.
  const useWorkspaceCredential = Boolean(credentialSet.status[provider].connectionId);
  const testBillingMode = useWorkspaceCredential ? "byok" : settings.billingMode;
  const credentialSource = testBillingMode === "byok" ? "workspace" : "rexnora";
  const env = buildWorkspaceAIProviderEnvironment(process.env, testBillingMode, credentialSet);
  const adapter = createDefaultAIProviderRegistry(env).get(provider)!;
  const required = provider === "cloudflare"
    ? ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]
    : [provider === "groq" ? "GROQ_API_KEY" : "GEMINI_API_KEY"];
  const keyStatus = credentialSet.status[provider];
  const missing = testBillingMode === "byok"
    ? (!keyStatus.saved || !credentialSet.credentials[provider]
        ? [keyStatus.error || (provider === "cloudflare" ? "Workspace Cloudflare account ID and API token" : "Workspace " + provider + " API key")]
        : [])
    : required.filter((key) => {
        const value = process.env[key];
        if (key === "CLOUDFLARE_ACCOUNT_ID") return !value || !/^[a-f0-9]{32}$/i.test(value.trim());
        return !value || !value.trim();
      });
  if (!adapter?.isConfigured() || missing.length) {
    return NextResponse.json({
      success: false, provider,
      code: "AI_NOT_CONFIGURED",
      missingCredentials: missing,
      reason: settings.billingMode === "byok"
        ? keyStatus.error || "Save a workspace API key before testing this provider."
        : provider === "cloudflare"
          ? "Cloudflare requires both CLOUDFLARE_ACCOUNT_ID (32 hexadecimal characters) and CLOUDFLARE_API_TOKEN."
          : "Missing server-side credential: " + (provider === "groq" ? "GROQ_API_KEY." : "GEMINI_API_KEY."),
      billingMode: settings.billingMode,
      credentialSource,
    }, { headers });
  }

  // Connectivity tests are real provider probes, not merely credential checks.
  // Use the exact same health scope as generation: workspace UUID for saved BYOK,
  // and platform for Rexnora-managed credentials.
  const circuitScopeKey = credentialSource === "workspace" ? access.workspace.id : "platform";
  const circuitStore = new SupabaseCircuitBreakerStore(circuitScopeKey);
  const circuitPolicy = getAICircuitPolicy(process.env);
  let circuitAdmission: CircuitAdmission;
  try {
    circuitAdmission = await circuitStore.acquire(provider, circuitPolicy, circuitScopeKey);
  } catch {
    return NextResponse.json({
      success: false,
      provider,
      code: "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
      reason: "Rexnora could not safely read shared provider health. The provider test was not sent.",
      billingMode: settings.billingMode,
      credentialSource,
      customerCreditsCharged: 0,
    }, { status: 503, headers });
  }
  if (!circuitAdmission.allowed) {
    return NextResponse.json({
      success: false,
      provider,
      code: "AI_PROVIDER_COOLDOWN",
      retryAfterMs: circuitAdmission.retryAfterMs,
      reason: "Another health probe is active or this provider is still cooling down. Retry after the indicated delay.",
      billingMode: settings.billingMode,
      credentialSource,
      customerCreditsCharged: 0,
    }, { status: 503, headers });
  }

  const started = Date.now();
  try {
    const result = await adapter.generateText({
      systemPrompt: "This is a provider connectivity check. Reply with only OK.",
      prompt: "Reply OK.",
      temperature: 0,
      // Gemini's max_tokens includes hidden thinking tokens. Keep this tiny probe
      // deterministic and reserve enough budget for its visible "OK" response.
      ...(provider === "gemini" ? { reasoningEffort: "none" as const } : {}),
      maxOutputTokens: 64,
    }, {
      task: "summarization",
      operationId: randomUUID(),
      timeoutMs: 12_000,
      deadlineAt: started + 13_000,
    });
    try {
      await circuitStore.record(provider, {
        success: true,
        statusCode: 200,
        probe: circuitAdmission.probe,
        policy: circuitPolicy,
      }, circuitScopeKey);
    } catch {
      return NextResponse.json({
        success: false, provider, code: "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
        reason: "The provider answered, but Rexnora could not persist its health result. The connection was not marked recovered.",
        customerCreditsCharged: 0,
      }, { status: 503, headers });
    }
    if (useWorkspaceCredential && keyStatus.connectionId) {
      const { error: updateError } = await createAdminClient().from("workspace_integrations").update({
        status: "connected",
        last_tested_at: new Date().toISOString(),
        last_test_status: "passed",
      }).eq("id", keyStatus.connectionId).eq("workspace_id", access.workspace.id).eq("provider", provider);
      if (updateError) {
        return NextResponse.json({
          success: false, provider, code: "AI_PROVIDER_STATUS_WRITE_FAILED",
          reason: "The provider accepted the test, but Rexnora could not persist the verified connection status. Retry the test.",
          providerStatus: null, customerCreditsCharged: 0,
        }, { status: 503, headers });
      }
    }
    return NextResponse.json({
      success: true,
      provider,
      model: result.model,
      durationMs: Math.max(0, Date.now() - started),
      message: "The provider accepted and completed a small test request.",
      billingMode: settings.billingMode,
      credentialSource,
      customerCreditsCharged: 0,
      note: credentialSource === "workspace"
        ? "Rexnora did not deduct AI credits. This test used the saved workspace key; the selected provider may bill that account directly."
        : "This connection test bypasses Rexnora customer-credit billing. The AI provider may still bill its own API usage.",
    }, { headers });
  } catch (caught) {
    const error = normalizeProviderError(caught, provider);
    const providerStatus = error.providerStatus ?? error.status ?? null;
    try {
      // HTTP 4xx request/model incompatibilities prove endpoint availability,
      // while auth/rate-limit/overload/timeout/network failures count against health.
      await circuitStore.record(provider, {
        success: !isAIProviderAvailabilityFailure(error),
        statusCode: providerStatus ?? 502,
        retryAfterMs: error.retryAfterMs,
        probe: circuitAdmission.probe,
        policy: circuitPolicy,
      }, circuitScopeKey);
    } catch {
      return NextResponse.json({
        success: false, provider, code: "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
        reason: "The provider test failed and Rexnora could not persist the health result.",
        billingMode: settings.billingMode,
        credentialSource,
        customerCreditsCharged: 0,
      }, { status: 503, headers });
    }
    if (useWorkspaceCredential && keyStatus.connectionId &&
        (providerStatus === 401 || providerStatus === 403 || error.code === "AI_INVALID_REQUEST" || !keyStatus.verified)) {
      await createAdminClient().from("workspace_integrations").update({
        status: "needs_attention",
        last_tested_at: new Date().toISOString(),
        last_test_status: "failed",
      }).eq("id", keyStatus.connectionId).eq("workspace_id", access.workspace.id).eq("provider", provider);
    }
    return NextResponse.json({
      success: false,
      provider,
      code: error.code,
      providerStatus,
      providerReasonCode: error.providerReason ?? null,
      retryAfterMs: error.retryAfterMs ?? null,
      durationMs: Math.max(0, Date.now() - started),
      reason: explain(error.code, providerStatus ?? undefined) + (error.providerReason ? " Provider reason: " + String(error.providerReason) + "." : ""),
      billingMode: settings.billingMode,
      credentialSource,
      customerCreditsCharged: 0,
    }, { headers });
  }
}
