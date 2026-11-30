import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("workspace provider settings are private and seeded for existing and future workspaces", () => {
  const sql = read("supabase/migrations/20261130060242_rexnora_workspace_ai_provider_controls.sql");
  assert.match(sql, /workspace_ai_provider_settings/);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /revoke all on public\.workspace_ai_provider_settings from public, anon, authenticated/i);
  assert.match(sql, /grant all on public\.workspace_ai_provider_settings to service_role/i);
  assert.match(sql, /insert into public\.workspace_ai_provider_settings\(workspace_id\)/i);
  assert.match(sql, /after insert on public\.workspaces/i);
  assert.match(sql, /set search_path = ''/i);
  assert.match(sql, /primary_provider in \('gemini', 'groq', 'cloudflare'\)/);
  assert.match(sql, /auto_fallback_enabled boolean not null default true/i);
});

test("provider settings API requires operations permission and reports safe configuration state", () => {
  const access = read("lib/ai/provider-admin.ts");
  const config = read("app/api/operations/providers/config/route.ts");
  assert.match(access, /hasWorkspacePermission\(supabase, workspace\.id, user\.id, "operations\.manage"\)/);
  assert.match(config, /configurationStatus/);
  assert.match(config, /missingCredentials/);
  assert.match(config, /fallbackQualified/);
  assert.match(config, /circuitState/);
  assert.match(config, /currentQualification/);
  assert.match(config, /upsert\(/);
  assert.doesNotMatch(config, /GEMINI_API_KEY\s*:\s*process\.env|GROQ_API_KEY\s*:\s*process\.env|CLOUDFLARE_API_TOKEN\s*:\s*process\.env/);
});

test("connection test calls one provider directly without consuming Rexnora credits", () => {
  const route = read("app/api/operations/providers/test/route.ts");
  assert.match(route, /getAIProviderManagerAccess/);
  assert.match(route, /adapter\.generateText/);
  assert.match(route, /maxOutputTokens:\s*8/);
  assert.match(route, /timeoutMs:\s*8_000/);
  assert.match(route, /customerCreditsCharged:\s*0/);
  assert.match(route, /provider may still bill its own API usage/i);
  assert.doesNotMatch(route, /reserve_ai_generation_usage|consume_ai_generation_usage/);
  assert.doesNotMatch(route, /console\.(log|error).*apiKey|Authorization.*JSON\.stringify/);
});

test("workflow generation reads workspace provider policy before reserving customer credits", () => {
  const route = read("app/api/ai/generate-workflow/route.ts");
  const settings = route.indexOf("getWorkspaceAIProviderSettings(workspace.id)");
  const reserve = route.indexOf('rpc("reserve_ai_generation_usage"');
  assert.ok(settings >= 0, "workspace AI provider settings must be loaded");
  assert.ok(reserve > settings, "provider policy must be read before credit reservation");
  assert.match(route, /AI_PRIMARY_PROVIDER:\s*providerSettings\.primaryProvider/);
  assert.match(route, /AI_AUTO_FALLBACK_ENABLED:\s*providerSettings\.autoFallbackEnabled\s*\?\s*"true"\s*:\s*"false"/);
  assert.match(route, /AI_FAILOVER_ORDER:\s*providerSettings\.fallbackOrder\.join\(","\)/);
  assert.match(route, /AI_PROVIDER_SETTINGS_UNAVAILABLE/);
});

test("automatic fallback can be disabled without changing the configured primary", () => {
  const router = read("lib/ai/router.ts");
  assert.match(router, /env\.AI_AUTO_FALLBACK_ENABLED !== "false"/);
  assert.match(router, /automaticFallbackEnabled\s*\?/);
});

test("provider console presents all providers, tests, primary selection and fallback policy", () => {
  const page = read("app/dashboard/operations/providers/page.tsx");
  assert.match(page, /"gemini","groq","cloudflare"/);
  assert.match(page, /Test connection/);
  assert.match(page, /Primary provider/);
  assert.match(page, /Automatic fallback/);
  assert.match(page, /Fallback priority 1/);
  assert.match(page, /Fallback priority 2/);
  assert.match(page, /Configured/);
  assert.match(page, /Unconfigured/);
  assert.match(page, /qualification/);
});
