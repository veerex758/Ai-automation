import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../.github/workflows/ai-quality-benchmark.yml", import.meta.url), "utf8");
const gatewayDoc = readFileSync(new URL("../docs/AI_GATEWAY_PHASE1.md", import.meta.url), "utf8");
const envExample = readFileSync(new URL("../.env.example", import.meta.url), "utf8");

test("provider quality benchmark is manual-only and cannot run on an arbitrary branch", () => {
  assert.match(workflow, /^on:\s*\n\s+workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(?:push|pull_request|schedule):/m);
  assert.match(workflow, /refs\/heads\/integration\/saas-core-stage3-realestate-20261123/);
  assert.match(workflow, /exit 1/);
});

test("benchmark offers one provider and one task per run, with bounded recovery probes", () => {
  for (const provider of ["gemini", "groq", "cloudflare"]) {
    assert.match(workflow, new RegExp("^\\s+- " + provider + "$", "m"));
  }
  for (const task of [
    "workflow_generation", "workflow_schema_repair", "workflow_debugging",
    "lead_qualification", "email_drafting", "data_extraction",
    "summarization", "agent_tool_calling",
  ]) {
    assert.match(workflow, new RegExp("^\\s+- " + task + "$", "m"));
  }
  assert.match(workflow, /recovery_probes:/);
  assert.match(workflow, /default: '4'/);
  assert.match(workflow, /'10'/);
  assert.match(workflow, /scripts\/run-ai-quality-benchmark\.ts/);
});

test("benchmark defaults to dry-run and requires secure metering configuration before persistence", () => {
  assert.match(workflow, /persist_qualification:[\s\S]*default: false/);
  assert.match(workflow, /args\.\+\+=?\s*\[\s*"--dry-run=true"\s*\]/);
  assert.match(workflow, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(workflow, /AI_QUALITY_PRICING_JSON/);
  assert.match(workflow, /secrets\.GEMINI_API_KEY/);
  assert.match(workflow, /secrets\.GROQ_API_KEY/);
  assert.match(workflow, /secrets\.CLOUDFLARE_API_TOKEN/);
  assert.match(workflow, /actions\/upload-artifact@v4/);
  assert.match(workflow, /retention-days: 14/);
});

test("gateway guide documents live-provider boundaries, quality qualification and credit reservation invariant", () => {
  assert.match(gatewayDoc, /Cloudflare is an implemented provider/);
  assert.match(gatewayDoc, /one idempotent logical operation/);
  assert.match(gatewayDoc, /reserve_ai_generation_usage/);
  assert.match(gatewayDoc, /consume_ai_generation_usage/);
  assert.match(gatewayDoc, /exact dataset SHA-256/);
  assert.match(gatewayDoc, /20 deterministic/);
  assert.match(gatewayDoc, /does not establish live provider credentials/);
  assert.match(gatewayDoc, /default branch/);
});

test("environment example keeps all provider keys server-side and documents qualification pricing", () => {
  for (const key of [
    "GEMINI_API_KEY", "GROQ_API_KEY", "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN", "AI_PRIMARY_PROVIDER", "AI_FAILOVER_ORDER",
    "AI_QUALITY_REQUIRE_PRIMARY_QUALIFICATION", "AI_QUALITY_PRICING_JSON",
  ]) {
    assert.match(envExample, new RegExp("^" + key + "=", "m"));
    assert.doesNotMatch(envExample, new RegExp("^NEXT_PUBLIC_" + key + "=", "m"));
  }
  assert.match(envExample, /gemini-3\.8-flash/);
  assert.match(envExample, /openai\/gpt-oss-120b/);
  assert.match(envExample, /@cf\/meta\/llama-3\.3-70b-instruct-fp8-fast/);
});
