import "server-only";
import { createAIGateway } from "@/lib/ai/gateway";
import { getWorkspaceAIProviderSettings } from "@/lib/ai/provider-settings";

/**
 * Creates the existing shared AI gateway with the selected workspace routing
 * policy. Provider credentials, health circuits and quality qualification stay
 * in the central registry/gateway; this helper does not create another router.
 */
export async function createWorkspaceAIGateway(workspaceId: string) {
  const settings = await getWorkspaceAIProviderSettings(workspaceId);
  const gateway = createAIGateway(undefined, {
    ...process.env,
    AI_PRIMARY_PROVIDER: settings.primaryProvider,
    AI_AUTO_FALLBACK_ENABLED: settings.autoFallbackEnabled ? "true" : "false",
    AI_FAILOVER_ORDER: settings.fallbackOrder.join(","),
  });
  return { gateway, settings };
}
