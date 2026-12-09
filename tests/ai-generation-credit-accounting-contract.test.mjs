import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/ai/generate-workflow/route.ts", import.meta.url), "utf8");
const gateway = readFileSync(new URL("../lib/ai/gateway.ts", import.meta.url), "utf8");
const circuitStore = readFileSync(new URL("../lib/ai/circuit-breaker.ts", import.meta.url), "utf8");
const usageModule = readFileSync(new URL("../lib/ai/usage.ts", import.meta.url), "utf8");
const reservationMigration = readFileSync(new URL("../supabase/migrations/20261128141622_rexnora_ai_generation_credit_reservations.sql", import.meta.url), "utf8");

test("workflow generation reserves before provider work and consumes only after the complete graph validates", () => {
  const reservation = route.indexOf('supabase.rpc("reserve_ai_generation_usage"');
  const generation = route.indexOf("await generateWorkflow(");
  const graphValidation = route.indexOf("validateRegisteredSteps(rebuilt)");
  const metering = route.indexOf('supabase.rpc("consume_ai_generation_usage"');
  const successLog = route.indexOf('outcome: "success"');
  assert.equal(route.includes('supabase.rpc("get_workspace_entitlements"'), false);
  assert.ok(reservation > 0);
  assert.ok(generation > reservation);
  assert.ok(graphValidation > generation);
  assert.ok(metering > graphValidation);
  assert.ok(successLog > metering);
  assert.equal((route.match(/reserve_ai_generation_usage/g) || []).length, 1);
  assert.equal((route.match(/consume_ai_generation_usage/g) || []).length, 1);
  assert.equal((route.match(/release_ai_generation_usage/g) || []).length, 1);
  assert.match(route, /AI_CREDIT_LIMIT_REACHED/);
  assert.match(route, /No Rexnora AI credit was charged/);
  assert.match(route, /AI_SUBSCRIPTION_INACTIVE/);
});

test("all provider attempts, schema repair, reservation and settlement share one logical operation ID", () => {
  assert.match(route, /Idempotency-Key/);
  assert.match(route, /const operationId = suppliedOperationId/);
  assert.match(route, /operationId,\s*signal: request\.signal/);
  assert.match(route, /p_operation_id: operationId/);
  assert.match(route, /p_request_fingerprint: requestFingerprint/);
  assert.match(route, /createHash\("sha256"\)/);
  assert.match(route, /p_provider_usage: Array\.from\(providerUsageByModel\.values\(\)\)/);
});

test("Gemini-to-Groq fallback stays inside one credit reservation and one settlement", () => {
  const reserveCalls = route.match(/reserve_ai_generation_usage/g) || [];
  const consumeCalls = route.match(/consume_ai_generation_usage/g) || [];
  const releaseCalls = route.match(/release_ai_generation_usage/g) || [];
  assert.equal(reserveCalls.length, 1, "provider fallback must not create another reservation");
  assert.equal(consumeCalls.length, 1, "provider fallback must still have one final customer charge site");
  assert.equal(releaseCalls.length, 1, "a failed logical operation has one idempotent release site");
  assert.match(route, /const operationId = suppliedOperationId/);
  assert.match(route, /operationId,\s*signal: request\.signal/);
  assert.match(gateway, /providerContext\(context, provider\.id, providerFallback\)/);
  assert.match(gateway, /continue;/);
});

test("a failed or malformed generation releases the hold in finally without consuming usage", () => {
  const reserve = route.indexOf('supabase.rpc("reserve_ai_generation_usage"');
  const consume = route.indexOf('supabase.rpc("consume_ai_generation_usage"');
  const finallyBlock = route.lastIndexOf("} finally");
  const releaseHelper = route.indexOf("releaseReservation = async");
  assert.ok(reserve >= 0 && consume > reserve);
  assert.ok(releaseHelper > reserve && releaseHelper < consume);
  assert.ok(finallyBlock > consume);
  assert.match(route, /if \(releaseReservation && !reservationConsumed\)/);
  assert.match(route, /await releaseReservation\(\);/);
  assert.match(reservationMigration, /expires_at timestamptz not null default now\(\) \+ interval '10 minutes'/);
});

test("provider and invalid-graph failures occur before customer credit metering", () => {
  const gatewayInvocation = route.indexOf("await gatewayForRequest.generateStructured(");
  const generation = route.indexOf("await generateWorkflow(");
  const metering = route.indexOf('supabase.rpc("consume_ai_generation_usage"');
  const catchBlock = route.indexOf("} catch (error)");
  assert.ok(gatewayInvocation >= 0 && generation > gatewayInvocation);
  assert.ok(metering > generation && catchBlock > metering);
  assert.match(route, /AI_PROVIDER_OVERLOADED/);
  assert.match(route, /AI_PROVIDER_COOLDOWN/);
  assert.ok(route.includes('errorCode: code'));
});

test("shared per-provider circuits gate generation and repair before the single credit charge site", () => {
  const gatewayInvocation = route.indexOf("await gatewayForRequest.generateStructured(");
  const generation = route.indexOf("await generateWorkflow(");
  const repair = route.indexOf("await repairRegistryStepInputs(");
  const validation = route.indexOf("validateRegisteredSteps(rebuilt)");
  const metering = route.indexOf('supabase.rpc("consume_ai_generation_usage"');

  assert.ok(gatewayInvocation >= 0 && generation > gatewayInvocation);
  assert.ok(repair > generation && validation > repair && metering > validation);
  assert.match(route, /AI_PROVIDER_CIRCUIT_UNAVAILABLE/);
  assert.match(route, /No Rexnora AI credit was charged/);
  assert.match(gateway, /await circuitStore\.acquire\(provider\.id, policy, circuitScopeKey\)/);
  assert.match(gateway, /if \(!admission\.allowed\)/);
  assert.match(gateway, /Never bypass shared-health storage failure/);
  assert.match(circuitStore, /class SupabaseCircuitBreakerStore/);
  assert.equal((route.match(/consume_ai_generation_usage/g) || []).length, 1);
  assert.doesNotMatch(route, /circuitClient\.rpc\("get_ai_provider_circuit_state"/);
});

test("provider telemetry remains separate from customer credit accounting", () => {
  assert.doesNotMatch(usageModule, /consume_ai_generation_usage/);
  assert.match(usageModule, /Provider token\/cost telemetry only/);
});


test("provider usage is collected per actual provider/model, not charged as separate customer credits", () => {
  assert.match(route, /providerUsageByModel = new Map/);
  assert.match(route, /recordedUsage\.inputTokens \+= Number\(attempt\.inputTokens\)/);
  assert.match(route, /recordedUsage\.outputTokens \+= Number\(attempt\.outputTokens\)/);
  assert.match(route, /recordedUsage\.fallbackUsed \|\|= attempt\.fallbackUsed === true/);
  assert.match(route, /p_provider_usage: Array\.from\(providerUsageByModel\.values\(\)\)/);
  assert.equal((route.match(/consume_ai_generation_usage/g) || []).length, 1);
  assert.doesNotMatch(usageModule, /consume_ai_generation_usage/);
});

test("shared AI provider attempts keep using the same operation identifier across retries and repair", () => {
  assert.match(gateway, /\.\.\.context,/);
  assert.match(gateway, /fallbackUsed,/);
  assert.match(gateway, /withProviderRetries/);
  assert.match(route, /operationId,\s*signal: request\.signal/);
  assert.match(route, /await repairRegistryStepInputs\([\s\S]*onProviderAttempt,[\s\S]*gatewayGenerateStructured/);
});


test("ambiguous settlement responses are resolved with the same operation reservation state", () => {
  assert.match(route, /AI_USAGE_SETTLEMENT_UNKNOWN/);
  assert.match(route, /releaseResult\?\.reason !== "already_consumed"/);
  assert.match(route, /releaseResult\?\.released === true \|\| releaseResult\?\.reason === "already_released"/);
  assert.match(route, /if \(releaseResult\?\.reason !== "already_consumed"\)/);
  assert.match(route, /Reuse the same Idempotency-Key/);
  assert.doesNotMatch(route, /Usage settlement is unavailable\. Your AI credit was not charged/);
});

test("Business outcome planning uses the same measured generation stage in BYOK and credit billing modes", async () => {
  const generator = readFileSync(new URL("../lib/workflows/ai-workflow-generator.cjs", import.meta.url), "utf8");
  const billingGate = route.indexOf('if (providerSettings.billingMode === "rexnora_credits")');
  const generation = route.indexOf("await generateWorkflow({");
  assert.ok(billingGate > 0 && generation > billingGate);
  assert.match(route, /stage: args\.stage/);
  assert.match(route, /providerAttemptObserver\?\.\(attempt, args\.task, args\.stage\)/);
  assert.match(generator, /stage: "business_outcome"/);
  assert.match(generator, /stage: "schema_repair"/);
  // Provider request construction is outside the billing-mode conditional;
  // credits mode adds one reservation/settlement lifecycle, while BYOK skips it.
  assert.match(route, /const gatewayGenerateStructured = async \(args:/);
  assert.match(route, /const result = await gatewayForRequest\.generateStructured\(/);
  assert.match(route, /if \(providerSettings\.billingMode === "rexnora_credits"\) \{/);
  assert.equal((route.match(/reserve_ai_generation_usage/g) || []).length, 1);
  assert.equal((route.match(/consume_ai_generation_usage/g) || []).length, 1);
});


test("over-complex plans are rejected before credit settlement and reservation cleanup remains active", () => {
  const feasibility = route.indexOf("assessWorkflowFeasibility({ steps: executableSteps })");
  const rejection = route.indexOf('errorCode: "AI_WORKFLOW_TOO_COMPLEX"');
  const metering = route.indexOf('supabase.rpc("consume_ai_generation_usage"');
  assert.ok(feasibility > 0 && rejection > feasibility && metering > rejection);
  assert.match(route, /suggestedSimplification|feasibility: workflowFeasibility/);
  assert.match(route, /if \(releaseReservation && !reservationConsumed\)/);
});
