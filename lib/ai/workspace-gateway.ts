import "server-only";
import { createAIGateway } from "@/lib/ai/gateway";
import { SupabaseCircuitBreakerStore } from "@/lib/ai/circuit-breaker";
import { getWorkspaceAIProviderSettings, type ManagedAIProviderId } from "@/lib/ai/provider-settings";
import { createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { buildWorkspaceAIProviderEnvironment, getWorkspaceAIProviderCredentials } from "@/lib/ai/workspace-provider-credentials";

export type WorkspaceAIGatewayOptions = {
  /** Restrict this request to one supported provider without changing workspace settings. */
  primaryProvider?: ManagedAIProviderId;
  /** Disable cross-provider failover for capabilities that must remain provider-specific. */
  disableFallback?: boolean;
};

/**
 * Creates the existing shared AI gateway with workspace routing and credentials.
 * Provider credentials, health circuits and quality qualification stay central;
 * callers can narrow (never broaden) the allowed route for a specific capability.
 */
export async function createWorkspaceAIGateway(
  workspaceId: string,
  options: WorkspaceAIGatewayOptions = {},
) {
  const settings = await getWorkspaceAIProviderSettings(workspaceId);
  const credentialSet = await getWorkspaceAIProviderCredentials(workspaceId);
  const baseEnv = buildWorkspaceAIProviderEnvironment(process.env, settings.billingMode, credentialSet);
  // Preserve the documented legacy platform-key alias without allowing BYOK
  // requests to fall back to deployment-wide credentials.
  const env = settings.billingMode === "rexnora_credits" && !baseEnv.GEMINI_API_KEY?.trim() && baseEnv.AIVANTA_AI_API_KEY?.trim()
    ? { ...baseEnv, GEMINI_API_KEY: baseEnv.AIVANTA_AI_API_KEY }
    : baseEnv;
  const routedEnv = {
    ...env,
    AI_PRIMARY_PROVIDER: options.primaryProvider ?? settings.primaryProvider,
    AI_AUTO_FALLBACK_ENABLED: options.disableFallback ? "false" : settings.autoFallbackEnabled ? "true" : "false",
    AI_FAILOVER_ORDER: options.disableFallback ? "" : settings.fallbackOrder.join(","),
  };
  // BYOK stays request-scoped and cannot silently fall back to platform keys.
  const registry = createDefaultAIProviderRegistry(routedEnv);
  const circuitScopeKey = settings.billingMode === "byok" ? workspaceId : "platform";
  const circuitStore = new SupabaseCircuitBreakerStore(circuitScopeKey);
  const gateway = createAIGateway(registry, routedEnv, circuitStore, undefined, circuitScopeKey);
  return { gateway, settings, providerCredentialStatus: credentialSet.status };
}
