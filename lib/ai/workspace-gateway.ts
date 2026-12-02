import "server-only";
import { createAIGateway } from "@/lib/ai/gateway";
import { SupabaseCircuitBreakerStore } from "@/lib/ai/circuit-breaker";
import { getWorkspaceAIProviderSettings } from "@/lib/ai/provider-settings";
import { createDefaultAIProviderRegistry } from "@/lib/ai/registry";
import { buildWorkspaceAIProviderEnvironment, getWorkspaceAIProviderCredentials } from "@/lib/ai/workspace-provider-credentials";

/**
 * Creates the existing shared AI gateway with the selected workspace routing
 * policy. Provider credentials, health circuits and quality qualification stay
 * in the central registry/gateway; this helper does not create another router.
 */
export async function createWorkspaceAIGateway(workspaceId: string) {
  const settings = await getWorkspaceAIProviderSettings(workspaceId);
  const credentialSet = await getWorkspaceAIProviderCredentials(workspaceId);
  const env = buildWorkspaceAIProviderEnvironment(process.env, settings.billingMode, credentialSet);
  const routedEnv = {
    ...env,
    AI_PRIMARY_PROVIDER: settings.primaryProvider,
    AI_AUTO_FALLBACK_ENABLED: settings.autoFallbackEnabled ? "true" : "false",
    AI_FAILOVER_ORDER: settings.fallbackOrder.join(","),
  };
  // Build adapters from request-scoped credentials so BYOK cannot silently
  // fall back to deployment-wide keys.
  const registry = createDefaultAIProviderRegistry(routedEnv);
  // BYOK health belongs to the workspace credential set. Rexnora-credit
  // traffic continues to share the health of Rexnora's platform credentials.
  const circuitScopeKey = settings.billingMode === "byok" ? workspaceId : "platform";
  const circuitStore = new SupabaseCircuitBreakerStore(circuitScopeKey);
  const gateway = createAIGateway(registry, routedEnv, circuitStore, undefined, circuitScopeKey);
  return { gateway, settings, providerCredentialStatus: credentialSet.status };
}
