import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

export const AI_PROVIDER_IDS = ["gemini", "groq", "cloudflare"] as const;
export type ManagedAIProviderId = (typeof AI_PROVIDER_IDS)[number];

export type WorkspaceAIProviderSettings = {
  billingMode: "rexnora_credits" | "byok";
  primaryProvider: ManagedAIProviderId;
  autoFallbackEnabled: boolean;
  fallbackOrder: ManagedAIProviderId[];
};

const isProviderId = (value: unknown): value is ManagedAIProviderId =>
  typeof value === "string" && (AI_PROVIDER_IDS as readonly string[]).includes(value);

export function normalizeWorkspaceAIProviderSettings(
  value: unknown,
  env: Record<string, string | undefined> = process.env,
): WorkspaceAIProviderSettings {
  const row = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const envPrimary = (env.AI_PRIMARY_PROVIDER || "gemini").trim().toLowerCase();
  const primaryProvider = isProviderId(row.primary_provider)
    ? row.primary_provider
    : isProviderId(envPrimary) ? envPrimary : "gemini";
  const envOrder = (env.AI_FAILOVER_ORDER || "groq,cloudflare")
    .split(",").map((entry) => entry.trim().toLowerCase());
  const sourceOrder = Array.isArray(row.fallback_order) ? row.fallback_order : envOrder;
  const fallbackOrder = [
    ...new Set(sourceOrder.filter(isProviderId).filter((provider) => provider !== primaryProvider)),
  ];
  for (const provider of AI_PROVIDER_IDS) {
    if (provider !== primaryProvider && !fallbackOrder.includes(provider)) fallbackOrder.push(provider);
  }
  return {
    billingMode: row.billing_mode === "byok" ? "byok" : "rexnora_credits",
    primaryProvider,
    autoFallbackEnabled: typeof row.auto_fallback_enabled === "boolean"
      ? row.auto_fallback_enabled : env.AI_AUTO_FALLBACK_ENABLED !== "false",
    fallbackOrder,
  };
}

export async function getWorkspaceAIProviderSettings(
  workspaceId: string,
): Promise<WorkspaceAIProviderSettings> {
  const { data, error } = await createAdminClient()
    .from("workspace_ai_provider_settings")
    .select("primary_provider,auto_fallback_enabled,fallback_order,billing_mode")
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) throw new Error("AI_PROVIDER_SETTINGS_UNAVAILABLE");
  return normalizeWorkspaceAIProviderSettings(data);
}
