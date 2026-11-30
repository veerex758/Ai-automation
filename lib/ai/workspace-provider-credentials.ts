import "server-only";

import { decryptWorkspaceCredentials } from "@/lib/integrations/workspace-credentials";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ManagedAIProviderId } from "@/lib/ai/provider-settings";

type ProviderCredential = {
  apiKey?: string;
  accountId?: string;
  apiToken?: string;
};

export type WorkspaceAIProviderCredentialStatus = {
  connectionId: string | null;
  saved: boolean;
  verified: boolean;
  integrationStatus: string | null;
  lastTestStatus: string | null;
  updatedAt: string | null;
  error: string | null;
};

export type WorkspaceAIProviderCredentialSet = {
  credentials: Partial<Record<ManagedAIProviderId, ProviderCredential>>;
  status: Record<ManagedAIProviderId, WorkspaceAIProviderCredentialStatus>;
};

const PROVIDERS: ManagedAIProviderId[] = ["gemini", "groq", "cloudflare"];

/**
 * Reads the latest workspace-owned provider credential from the existing
 * encrypted integration vault. Secrets are decrypted only on the server and
 * are never returned to the browser or included in telemetry.
 *
 * By default only a successfully tested connection is eligible for runtime
 * routing. Connection-test routes may opt into includeUnverified so a newly
 * saved key can be tested before it is marked ready.
 */
export async function getWorkspaceAIProviderCredentials(
  workspaceId: string,
  options: { includeUnverified?: boolean } = {},
): Promise<WorkspaceAIProviderCredentialSet> {
  const status = Object.fromEntries(PROVIDERS.map((provider) => [provider, {
    connectionId: null,
    saved: false,
    verified: false,
    integrationStatus: null,
    lastTestStatus: null,
    updatedAt: null,
    error: null,
  }])) as Record<ManagedAIProviderId, WorkspaceAIProviderCredentialStatus>;
  const credentials: Partial<Record<ManagedAIProviderId, ProviderCredential>> = {};
  const db = createAdminClient();

  const { data: rows, error } = await db.from("workspace_integrations")
    .select("id,provider,status,last_test_status,updated_at")
    .eq("workspace_id", workspaceId)
    .in("provider", PROVIDERS)
    .order("updated_at", { ascending: false });
  if (error) throw new Error("AI_PROVIDER_CREDENTIAL_QUERY_FAILED");

  for (const provider of PROVIDERS) {
    const row = (rows ?? []).find((item) => item.provider === provider);
    if (!row) continue;
    const verified = row.status === "connected" && row.last_test_status === "passed";
    status[provider] = {
      connectionId: row.id,
      saved: false,
      verified,
      integrationStatus: row.status,
      lastTestStatus: row.last_test_status,
      updatedAt: row.updated_at,
      error: null,
    };

    const { data: secret, error: secretError } = await db.from("workspace_integration_secrets")
      .select("encrypted_credentials,encryption_version")
      .eq("integration_id", row.id)
      .maybeSingle();
    if (secretError) {
      status[provider].error = "Stored provider credential could not be read.";
      continue;
    }
    if (!secret?.encrypted_credentials || !["v1", "v2"].includes(secret.encryption_version)) {
      status[provider].error = "No encrypted provider credential is attached to this connection.";
      continue;
    }

    let value: ProviderCredential | undefined;
    try {
      const associatedData = secret.encryption_version === "v2"
        ? workspaceId + ":" + provider + ":" + row.id
        : workspaceId + ":" + provider;
      const decoded = decryptWorkspaceCredentials(secret.encrypted_credentials, undefined, associatedData);
      value = decoded[provider as keyof typeof decoded] as ProviderCredential | undefined;
    } catch {
      status[provider].error = "The saved key could not be decrypted. Re-save it after checking credential encryption settings.";
      continue;
    }

    const valid = provider === "cloudflare"
      ? Boolean(value?.accountId && /^[a-f0-9]{32}$/i.test(value.accountId.trim()) && value?.apiToken?.trim())
      : Boolean(value?.apiKey?.trim());
    if (!valid) {
      status[provider].error = "The saved provider credential is missing required fields.";
      continue;
    }
    status[provider].saved = true;
    if (verified || options.includeUnverified === true) credentials[provider] = value;
  }

  return { credentials, status };
}

/** Build an isolated request-scoped environment. BYOK never falls back to platform keys. */
export function buildWorkspaceAIProviderEnvironment(
  base: Record<string, string | undefined>,
  billingMode: "rexnora_credits" | "byok",
  credentialSet: WorkspaceAIProviderCredentialSet,
): Record<string, string | undefined> {
  if (billingMode === "rexnora_credits") return { ...base };
  return {
    ...base,
    GEMINI_API_KEY: credentialSet.credentials.gemini?.apiKey ?? "",
    GROQ_API_KEY: credentialSet.credentials.groq?.apiKey ?? "",
    CLOUDFLARE_ACCOUNT_ID: credentialSet.credentials.cloudflare?.accountId ?? "",
    CLOUDFLARE_API_TOKEN: credentialSet.credentials.cloudflare?.apiToken ?? "",
  };
}
