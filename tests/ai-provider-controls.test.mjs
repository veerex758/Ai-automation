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
  const byok = read("supabase/migrations/20261130111804_rexnora_workspace_ai_byok_controls.sql");
  assert.match(byok, /billing_mode in/);
  assert.match(byok, /cloudflare/);
  assert.match(byok, /save_workspace_integration_connection/);
});

test("provider settings API requires operations permission and reports safe configuration state", () => {
  const access = read("lib/ai/provider-admin.ts");
  const config = read("app/api/operations/providers/config/route.ts");
  assert.match(access, /hasWorkspacePermission\(supabase, workspace\.id, user\.id, "operations\.manage"\)/);
  assert.match(config, /configurationStatus/);
  assert.match(config, /getWorkspaceAIProviderCredentials/);
  assert.match(config, /credentialSource/);
  assert.match(config, /unavailable/);
  assert.match(config, /missingCredentials/);
  assert.match(config, /fallbackQualified/);
  assert.match(config, /circuitState/);
  assert.match(config, /currentQualification/);
  assert.match(config, /upsert\(/);
  assert.doesNotMatch(config, /GEMINI_API_KEY\s*:\s*process\.env|GROQ_API_KEY\s*:\s*process\.env|CLOUDFLARE_API_TOKEN\s*:\s*process\.env/);
});

test("changing billing mode revalidates the selected provider before saving", () => {
  const config = read("app/api/operations/providers/config/route.ts");
  assert.ok(config.includes("if (currentSettings.primaryProvider !== id || currentSettings.billingMode !== billingMode) {"));
  assert.ok(config.includes('if ((currentSettings.primaryProvider !== id || currentSettings.billingMode !== billingMode) && process.env.AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION === "true") {'));
  assert.ok(config.indexOf("currentSettings.billingMode !== billingMode") < config.indexOf(".upsert("));
});

test("connection test calls one provider directly without consuming Rexnora credits", () => {
  const route = read("app/api/operations/providers/test/route.ts");
  assert.match(route, /getAIProviderManagerAccess/);
  assert.match(route, /getWorkspaceAIProviderCredentials/);
  assert.match(route, /useWorkspaceCredential = Boolean\(credentialSet\.status\[provider\]\.connectionId\)/);
  assert.match(route, /credentialSource/);
  assert.match(route, /buildWorkspaceAIProviderEnvironment/);
  assert.match(route, /billingMode/);
  assert.match(route, /if \(useWorkspaceCredential && keyStatus\.connectionId\)/);
  assert.match(route, /if \(useWorkspaceCredential && keyStatus\.connectionId &&/);
  assert.match(route, /adapter\.generateText/);
  assert.match(route, /maxOutputTokens:\s*64/);
  assert.match(route, /timeoutMs:\s*12_000/);
  assert.match(route, /deadlineAt:\s*started \+ 13_000/);
  assert.match(route, /within the 12-second test window/);
  assert.match(route, /reasoningEffort: "none"/);
  assert.match(route, /timeoutMs:\s*8_000/);
  assert.match(route, /customerCreditsCharged:\s*0/);
  assert.match(route, /provider may still bill its own API usage/i);
  assert.doesNotMatch(route, /reserve_ai_generation_usage|consume_ai_generation_usage/);
  assert.doesNotMatch(route, /console\.(log|error).*apiKey|Authorization.*JSON\.stringify/);
});

test("workflow generation uses the shared workspace gateway before making a single optional credit reservation", () => {
  const route = read("app/api/ai/generate-workflow/route.ts");
  const gateway = read("lib/ai/workspace-gateway.ts");
  const settings = route.indexOf("createWorkspaceAIGateway(workspace.id)");
  const reserve = route.indexOf('rpc("reserve_ai_generation_usage"');
  assert.ok(settings >= 0, "workspace AI provider settings must be loaded through the shared gateway");
  assert.ok(reserve > settings, "provider policy must be read before any credit reservation");
  assert.match(gateway, /AI_PRIMARY_PROVIDER:\s*options\.primaryProvider\s*\?\?\s*settings\.primaryProvider/);
  assert.match(gateway, /AI_AUTO_FALLBACK_ENABLED:\s*options\.disableFallback\s*\?\s*"false"\s*:\s*settings\.autoFallbackEnabled\s*\?\s*"true"\s*:\s*"false"/);
  assert.match(gateway, /AI_FAILOVER_ORDER:\s*options\.disableFallback\s*\?\s*""\s*:\s*settings\.fallbackOrder\.join\(","\)/);
  assert.match(route, /providerSettings\.billingMode === "rexnora_credits"/);
  assert.match(route, /BYOK requests are billed directly by the selected provider/);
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
  assert.match(page, /Unavailable/);
  assert.match(page, /Use my own provider API keys/);
  assert.match(page, /Save encrypted key/);
  assert.match(page, /Remove key/);
  assert.match(page, /qualification/);
});


test("BYOK resolves tested workspace credentials from the existing encrypted integration vault and fails closed", () => {
  const credentials = read("lib/ai/workspace-provider-credentials.ts");
  const gateway = read("lib/ai/workspace-gateway.ts");
  const integrationRoute = read("app/api/integrations/workspace/route.ts");
  assert.match(credentials, /workspace_integrations/);
  assert.match(credentials, /workspace_integration_secrets/);
  assert.match(credentials, /decryptWorkspaceCredentials/);
  assert.match(credentials, /workspaceId \+ ":" \+ provider \+ ":" \+ row\.id/);
  assert.match(credentials, /CLOUDFLARE_API_TOKEN/);
  assert.match(credentials, /GEMINI_API_KEY: credentialSet\.credentials\.gemini\?\.apiKey \?\? ""/);
  assert.match(credentials, /GROQ_API_KEY: credentialSet\.credentials\.groq\?\.apiKey \?\? ""/);
  assert.match(gateway, /createDefaultAIProviderRegistry\(routedEnv\)/);
  assert.match(integrationRoute, /cloudflare: "Cloudflare Workers AI"/);
  assert.doesNotMatch(credentials, /console\.(log|error)/);
});

test("workspace BYOK provider keys are only marked ready after a successful direct connection test", () => {
  const route = read("app/api/operations/providers/test/route.ts");
  assert.match(route, /status: "connected"/);
  assert.match(route, /last_test_status: "passed"/);
  assert.match(route, /status: "needs_attention"/);
  assert.match(route, /last_test_status: "failed"/);
  assert.match(route, /customerCreditsCharged: 0/);
});

test("provider connection tests acquire and record the same scoped health circuit as generation", () => {
  const route = read("app/api/operations/providers/test/route.ts");
  const gateway = read("lib/ai/gateway.ts");
  assert.match(route, /new SupabaseCircuitBreakerStore\(circuitScopeKey\)/);
  assert.match(route, /credentialSource === "workspace" \? access\.workspace\.id : "platform"/);
  assert.match(route, /await circuitStore\.acquire\(provider, circuitPolicy, circuitScopeKey\)/);
  assert.match(route, /if \(!circuitAdmission\.allowed\)/);
  assert.match(route, /probe: circuitAdmission\.probe/);
  assert.match(route, /await circuitStore\.record\(provider/);
  assert.match(route, /success: !isAIProviderAvailabilityFailure\(error\)/);
  assert.match(route, /getAICircuitPolicy\(process\.env\)/);
  assert.match(gateway, /export function isAIProviderAvailabilityFailure/);
  assert.match(gateway, /export function getAICircuitPolicy/);
  assert.match(route, /customerCreditsCharged: 0/);
});


test("Cloudflare Workers AI uses a read-only credential validation endpoint in workspace connections", () => {
  const route = read("app/api/integrations/workspace/test/route.ts");
  const page = read("app/dashboard/connections/page.tsx");
  assert.match(route, /"groq", "cloudflare", "perplexity"/);
  assert.match(route, /accounts\/" \+ encodeURIComponent\(account\) \+ "\/ai\/models\/search\?per_page=1/);
  assert.match(route, /Workers AI Read or Write permission/);
  assert.match(page, /cloudflare: \{ label: "Cloudflare Workers AI"/);
});


test("oversized provider responses preserve credit reservations in credits mode and never charge BYOK", () => {
  const route = read("app/api/ai/generate-workflow/route.ts");
  const gateway = read("lib/ai/workspace-gateway.ts");
  assert.match(route, /AI_REQUEST_TOO_LARGE: \{ status: 413,/);
  assert.match(route, /complete serialized workflow request exceeds this model's conservative safe input budget/i);
  assert.match(route, /if \(providerSettings\.billingMode === "rexnora_credits"\)/);
  assert.match(route, /rpc\("reserve_ai_generation_usage"/);
  assert.match(route, /rpc\("release_ai_generation_usage"/);
  assert.match(route, /if \(releaseReservation && !reservationConsumed\)/);
  assert.match(route, /BYOK requests are billed directly by the selected provider/);
  assert.match(route, /AI_REQUEST_TOO_LARGE/);
  assert.match(gateway, /settings\.billingMode/);
  // The generation gateway does not decide billing or mutate the credit wallet.
  assert.doesNotMatch(gateway, /reserve_ai_generation_usage|consume_ai_generation_usage|release_ai_generation_usage/);
});


test("provider circuits use workspace scope for BYOK and a platform scope for Rexnora credits", () => {
  const gateway = read("lib/ai/workspace-gateway.ts");
  const store = read("lib/ai/circuit-breaker.ts");
  const migration = read("supabase/migrations/20261130153000_rexnora_workspace_scoped_ai_provider_circuits.sql");
  assert.match(gateway, /settings\.billingMode === "byok" \? workspaceId : "platform"/);
  assert.match(gateway, /new SupabaseCircuitBreakerStore\(circuitScopeKey\)/);
  assert.match(store, /p_scope_key: scopeKey/);
  assert.match(migration, /primary key \(scope_key, provider\)/i);
  assert.match(migration, /foreign key \(scope_key, provider\)/i);
  assert.match(migration, /p_scope_key/);
  assert.match(migration, /'platform'/);
  assert.match(migration, /security definer/i);
  assert.match(migration, /auth\.jwt\(\).*service_role/i);
});

test("provider configuration reads the same workspace-scoped health that generation uses", () => {
  const config = read("app/api/operations/providers/config/route.ts");
  assert.match(config, /const circuitScopeKey = settings\.billingMode === "byok" \? workspaceId : "platform"/);
  assert.match(config, /get_ai_provider_circuit_health.*p_scope_key: circuitScopeKey/);
});


test("four-mode Business outcome smoke test uses the real planner and always releases temporary credit holds", () => {
  const route = read("app/api/operations/providers/benchmark/route.ts");
  const page = read("app/dashboard/operations/providers/page.tsx");
  const generator = read("scripts/run-ai-quality-benchmark.ts");
  assert.match(route, /getAIProviderManagerAccess/);
  assert.match(route, /getWorkspaceAIProviderCredentials/);
  assert.match(route, /credentials\.status\[provider as AIProviderId\]\.verified/);
  assert.match(route, /billingMode === "byok"/);
  assert.match(route, /billingMode === "rexnora_credits"/);
  assert.match(route, /rpc\("reserve_ai_generation_usage"/);
  assert.match(route, /rpc\("release_ai_generation_usage"/);
  assert.match(route, /finally \{/);
  assert.match(route, /creditLedgerStatus = reservationReleased \? "released_verified" : "release_unverified"/);
  assert.match(route, /AI_CREDIT_RESERVATION_RELEASE_FAILED/);
  assert.doesNotMatch(route, /rpc\("consume_ai_generation_usage"/);
  assert.match(route, /generateWorkflow\(/);
  assert.match(route, /WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA/);
  assert.match(route, /schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA/);
  assert.match(route, /getRequestBudgets\([\s\S]*schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA/);
  assert.match(route, /getExecutableNodeCatalog\(\)/);
  assert.match(route, /validateRegisteredSteps\(/);
  assert.match(route, /saved: false/);
  assert.match(route, /activated: false/);
  assert.match(route, /executed: false/);
  assert.match(page, /Run all four Business outcome checks/);
  assert.match(page, /provider:"groq",billingMode:"rexnora_credits"/);
  assert.match(page, /provider:"cloudflare",billingMode:"rexnora_credits"/);
  assert.match(page, /provider:"groq",billingMode:"byok"/);
  assert.match(page, /provider:"cloudflare",billingMode:"byok"/);
  assert.match(page, /\/api\/operations\/providers\/benchmark/);
  assert.match(generator, /generateWorkflow/);
  assert.match(generator, /getExecutableNodeCatalog/);
  assert.match(generator, /validateRegisteredSteps/);
  assert.match(generator, /stage: "business_outcome"/);
});


test("Cloudflare receives one bounded attempt and cannot consume the workflow generation retry deadline", () => {
  const gateway = read("lib/ai/gateway.ts");
  assert.match(gateway, /provider === "cloudflare"/);
  assert.match(gateway, /maxAttempts: qualificationProbe \? 2 : 1/);
  assert.match(gateway, /maxRateLimitRetries: qualificationProbe \? 1 : 0/);
  assert.match(gateway, /baseDelayMs: 1_000/);
  assert.match(gateway, /maxInlineWaitMs: 2_500/);
  assert.match(gateway, /maxRateLimitRetries: qualificationProbe \? 1 : 0/);
  assert.match(gateway, /context\.qualificationProbe \? 25_000 : 12_000/);
  assert.match(gateway, /qualificationProbe \? 25_000 : 12_000/);
  assert.match(gateway, /retryPolicyForProvider\(provider\.id, context\.qualificationProbe === true\)/);
  assert.match(gateway, /qualificationProbe = false/);
});

test("Groq GPT-OSS structured output disables reasoning with the supported flag and keeps strict JSON validation", () => {
  const groq = read("lib/ai/providers/groq.ts");
  assert.match(groq, /gpt-oss-\(\?:20b\|120b\)/i);
  assert.match(groq, /Return exactly one valid JSON object/);
  assert.match(groq, /response_format: \{ type: "json_object" \}/);
  assert.match(groq, /include_reasoning: false, reasoning_effort: "medium"/);
  assert.match(groq, /maxOutputTokens \?\? \(isGPTOSS \? 4096 : 2200\)/);
  assert.match(groq, /mergeSystemIntoUser = false/);
  assert.match(groq, /content: \[systemPrompt, request\.prompt\]\.filter/);
  assert.doesNotMatch(groq, /reasoning_format: "hidden"/);
  assert.match(groq, /parseStructuredJson<T>\(content\.text, "groq", input\.validate\)/);
  assert.match(groq, /temperature: input\.temperature \?\? \(isGPTOSS \? 0\.6 : 0\.2\)/);
});


test("full model qualification runs the 20 real Business outcome samples plus three recovery probes", () => {
  const route = read("app/api/operations/providers/qualify/route.ts");
  const page = read("app/dashboard/operations/providers/page.tsx");
  const scheduler = read("lib/ai/quality/provider-scheduler.ts");
  assert.match(route, /const providers = new Set<AIProviderId>\(\["gemini", "groq", "cloudflare"\]\)/);
  assert.match(route, /getWorkspaceAIProviderCredentials/);
  assert.match(route, /credentials\.status\[providerId\]\.verified/);
  assert.match(route, /buildWorkspaceAIProviderEnvironment\(process\.env, "byok", credentials\)/);
  assert.match(route, /baseEnv\.GEMINI_AI_MODEL \|\| "gemini-3\.8-flash"/);
  assert.match(route, /baseEnv\.GEMINI_FALLBACK_MODEL \|\| "gemini-3\.5-flash-lite"/);
  assert.match(route, /AI_QUALIFICATION_MODEL_NOT_CONFIGURED/);
  assert.ok(route.includes("/^[a-zA-Z0-9@._:/-]{1,100}$/")); // Cloudflare @cf model IDs must pass preflight.
  assert.match(route, /gemini\/gemini-3\.5-flash-lite/);
  assert.match(route, /inputUsdPer1MTokens: 0\.30/);
  assert.match(route, /outputUsdPer1MTokens: 2\.50/);
  assert.match(route, /GEMINI_AI_MODEL: selectedModel/);
  assert.match(route, /AI_QUALIFICATION_MODEL_MISMATCH/);
  assert.match(route, /requestedModel \|\| configuredModels\[0\]/);
  assert.match(route, /input\.model !== undefined/);
  assert.match(read("app/api/operations/providers/config/route.ts"), /qualificationModelsFor/);

  assert.match(route, /getAIQualityCases\("workflow_generation"\)/);
  assert.match(route, /cases\.length !== 20/);
  assert.match(route, /AIProviderQualificationRunStore/);
  assert.match(route, /runStore\.create\(/);
  assert.match(route, /runStore\.claim\(/);
  assert.match(route, /runStore\.append\(/);
  assert.match(route, /getQualificationSchedule\(providerId, scheduleFailures, usageWindow, env\)/);
  assert.match(route, /providerUsage\.push/);
  assert.match(route, /requestExceedsSoftTokenLimit/);
  assert.match(route, /AI_QUALIFICATION_SOFT_TPM_EXCEEDED/);
  assert.match(route, /if \(nextSampleIndex < cases\.length\)/);
  assert.match(route, /runSample\(cases\[nextSampleIndex\]!\)/);
  assert.match(route, /runRecoveryProbe\(cases\[nextRecoveryCount\]!\)/);
  assert.match(route, /retryAfterMs/);
  assert.match(scheduler, /const prefix = "AI_QUALIFICATION_"/);
  assert.match(scheduler, /prefix \+ "_MIN_INTERVAL_MS"/);
  assert.match(scheduler, /prefix \+ "_429_BACKOFF_MS"/);
  assert.match(scheduler, /prefix \+ "_SOFT_TOKENS_PER_MINUTE"/);
  assert.match(scheduler, /prefix \+ "_SOFT_REQUESTS_PER_MINUTE"/);
  assert.doesNotMatch(route, /mapLimit|firstWaveJobs|secondWaveJobs/);
  assert.match(route, /providerFailures: combinedFailures/);
  assert.match(route, /validationIssues/);
  assert.match(route, /new InMemoryCircuitBreakerStore\(\), newProviderFailures/);
  assert.doesNotMatch(route, /SupabaseCircuitBreakerStore/);
  assert.match(route, /timeoutMs: 25_000/);
  assert.match(route, /qualificationProbe: true/);
  assert.match(route, /started \+ 52_000/);
  assert.match(route, /generateWorkflow\(/);
  assert.match(route, /getExecutableNodeCatalog\(\)/);
  assert.match(route, /validateWorkflowPlannerEnvelope/);
  assert.match(route, /schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA/);
  assert.match(route, /getRequestBudgets\([\s\S]*schema: WORKFLOW_PLANNER_ENVELOPE_JSON_SCHEMA/);
  assert.match(route, /validateRegisteredSteps\(/);
  assert.match(route, /assessAIModelQualification\("workflow_generation"/);
  assert.match(route, /recordEvaluation\(/);
  assert.match(route, /MODEL_PRICING/);
  assert.match(route, /providerFailures\.push/);
  assert.match(route, /providerMessageCode/);
  assert.match(route, /providerParam/);
  assert.match(route, /providerFailures: combinedFailures\.slice\(0, 40\)/);
  assert.doesNotMatch(route, /providerMessage: attempt|rawMessage|prompt: attempt/);
  assert.match(route, /costForUsage/);
  assert.match(route, /costForProviderAttempts/);
  assert.match(route, /usageByModel = new Map/);
  assert.match(route, /attempt\.providerCostUsd/);
  assert.match(route, /onProviderAttempt,\s*\}\);/);
  assert.match(route, /costBasis: "Provider-reported attempt cost/);
  assert.match(route, /customerCreditsCharged: 0/);
  assert.doesNotMatch(route, /reserve_ai_generation_usage|consume_ai_generation_usage|release_ai_generation_usage/);
  assert.match(page, /Run 20-sample qualification/);
  assert.match(page, /requestIndex<30/);
  assert.match(page, /runId/);
  assert.match(page, /complete===false/);
  assert.match(page, /result\.progress\.samplesCompleted/);
  assert.match(page, /gemini-model-qualification/);
  assert.match(page, /gemini-3\.5-flash-lite/);
  assert.match(page, /runQualification\("gemini",model\)/);
  assert.match(page, /qualificationModels/);
  assert.match(page, /result\.providerFailures/);
  assert.match(page, /providerMessageCode/);
  assert.match(page, /\/api\/operations\/providers\/qualify/);
  assert.match(page, /directly by the selected Gemini, Groq or Cloudflare provider/);
});


test("only qualification requests can extend Cloudflare beyond the 12-second user-generation cap", () => {
  const gateway = read("lib/ai/gateway.ts");
  const types = read("lib/ai/types.ts");
  assert.match(types, /qualificationProbe\?: boolean/);
  assert.match(gateway, /context\.qualificationProbe \? 25_000 : 12_000/);
  assert.match(gateway, /context\.qualificationProbe \? 25_000 : 12_000/);
  assert.match(gateway, /maxAttempts: qualificationProbe \? 2 : 1/);
  assert.match(gateway, /context\.qualificationProbe === true/);
  const qualify = read("app/api/operations/providers/qualify/route.ts");
  const recoveryBlock = qualify.slice(
    qualify.indexOf("const runRecoveryProbe"),
    qualify.indexOf("type QualificationJob"),
  );
  assert.equal((recoveryBlock.match(/runBusinessOutcome\(/g) ?? []).length, 1,
    "each recovery probe must be one bounded workflow-generation operation");
});


test("provider qualification runs are isolated, resumable and serialized per workspace/provider", () => {
  const migration = read("supabase/migrations/20261201160000_rexnora_resumable_provider_qualification.sql");
  const store = read("lib/ai/quality/qualification-runs.ts");
  const route = read("app/api/operations/providers/qualify/route.ts");
  const page = read("app/dashboard/operations/providers/page.tsx");

  assert.match(migration, /ai_provider_qualification_runs/);
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /revoke all on public\.ai_provider_qualification_runs from public, anon, authenticated/i);
  assert.match(migration, /grant all on public\.ai_provider_qualification_runs to service_role/i);
  assert.match(migration, /unique index if not exists ai_provider_qualification_runs_one_active_provider_idx/i);
  assert.match(migration, /claim_ai_provider_qualification_run/);
  assert.match(migration, /append_ai_provider_qualification_batch/);
  assert.match(migration, /security invoker/gi);
  assert.doesNotMatch(migration, /security definer/i);
  assert.match(migration, /lease_token/);
  assert.match(migration, /p_expected_sample_index/);
  assert.match(migration, /p_next_sample_index between r\.next_sample_index and r\.next_sample_index \+ 1/);
  assert.match(migration, /p_recovery_count between r\.recovery_count and r\.recovery_count \+ 1/);
  assert.match(migration, /jsonb_array_length\(coalesce\(p_observations/);
  assert.match(migration, /jsonb_array_length\(coalesce\(p_recovery_results/);
  assert.match(store, /async findActive\(/);
  assert.match(store, /async claim\(/);
  assert.match(store, /async append\(/);
  assert.match(route, /runStore\.findActive\(/);
  assert.match(route, /runStore\.claim\(/);
  assert.match(route, /nextSampleIndex = run\.next_sample_index/);
  assert.match(route, /nextRecoveryCount = run\.recovery_count/);
  assert.match(route, /AI_QUALIFICATION_RUN_ALREADY_ACTIVE/);
  assert.match(page, /payload=\{provider:id/);
  assert.match(page, /runId\?\{runId\}/);
});


test("qualification scheduler tracks TPM/RPM from actual provider attempts, not context tokens", () => {
  const scheduler = read("lib/ai/quality/provider-scheduler.ts");
  const route = read("app/api/operations/providers/qualify/route.ts");
  assert.match(scheduler, /softTokensPerMinute/);
  assert.match(scheduler, /softRequestsPerMinute/);
  assert.match(scheduler, /observedTokensLastMinute/);
  assert.match(scheduler, /observedRequestsLastMinute/);
  assert.match(scheduler, /requestExceedsSoftTokenLimit/);
  assert.match(route, /inputTokens: Number\.isSafeInteger\(attempt\.inputTokens\)/);
  assert.match(route, /outputTokens: Number\.isSafeInteger\(attempt\.outputTokens\)/);
  assert.match(route, /status: attempt\.status/);
  assert.match(route, /retryAfterMs: attempt\.retryAfterMs/);
  assert.match(route, /providerAttempts: recoveryUsage/);
  assert.match(route, /providerAttempts: sampleUsage/);
});
