import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getAIProviderManagerAccess } from "@/lib/ai/provider-admin";
import { createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { normalizeProviderError } from "@/lib/ai/errors";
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
  if (code === "AI_TIMEOUT" || status === 408 || status === 504) return "The provider did not respond within the 8-second test window.";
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
  const adapter = createDefaultAIProviderRegistry(process.env).get(provider)!;
  const required = provider === "cloudflare"
    ? ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]
    : [provider === "groq" ? "GROQ_API_KEY" : "GEMINI_API_KEY"];
  const missing = required.filter((key) => {
    const value = process.env[key];
    if (key === "CLOUDFLARE_ACCOUNT_ID") return !value || !/^[a-f0-9]{32}$/i.test(value.trim());
    return !value || !value.trim();
  });
  if (!adapter.isConfigured() || missing.length) {
    return NextResponse.json({
      success: false, provider,
      code: "AI_NOT_CONFIGURED",
      missingCredentials: missing,
      reason: provider === "cloudflare"
        ? "Cloudflare requires both CLOUDFLARE_ACCOUNT_ID (32 hexadecimal characters) and CLOUDFLARE_API_TOKEN."
        : "Missing server-side credential: " + (provider === "groq" ? "GROQ_API_KEY." : "GEMINI_API_KEY."),
    }, { headers });
  }

  const started = Date.now();
  try {
    const result = await adapter.generateText({
      systemPrompt: "This is a provider connectivity check. Reply with only OK.",
      prompt: "Reply OK.",
      temperature: 0,
      maxOutputTokens: 8,
    }, {
      task: "summarization",
      operationId: randomUUID(),
      timeoutMs: 8_000,
      deadlineAt: started + 8_500,
    });
    return NextResponse.json({
      success: true,
      provider,
      model: result.model,
      durationMs: Math.max(0, Date.now() - started),
      message: "The provider accepted and completed a small test request.",
      customerCreditsCharged: 0,
      note: "This test bypasses Rexnora customer-credit billing. The AI provider may still bill its own API usage.",
    }, { headers });
  } catch (caught) {
    const error = normalizeProviderError(caught, provider);
    return NextResponse.json({
      success: false,
      provider,
      code: error.code,
      providerStatus: error.providerStatus ?? error.status ?? null,
      providerReasonCode: error.providerReason ?? null,
      retryAfterMs: error.retryAfterMs ?? null,
      durationMs: Math.max(0, Date.now() - started),
      reason: explain(error.code, error.providerStatus ?? error.status),
      customerCreditsCharged: 0,
    }, { headers });
  }
}
