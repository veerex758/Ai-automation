import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("workflow lifecycle E2E runs automatically on the canonical staging branch and remains dry-run safe", async () => {
  const workflow = await readFile(new URL("../.github/workflows/workflow-lifecycle-e2e.yml", import.meta.url), "utf8");
  const spec = await readFile(new URL("../e2e/workflow-lifecycle.spec.ts", import.meta.url), "utf8");
  const stagingHelper = await readFile(new URL("../e2e/helpers/staging.ts", import.meta.url), "utf8");

  assert.ok(workflow.includes("  push:\n    branches:\n      - integration/saas-core-stage3-realestate-20261123"));
  assert.ok(!workflow.includes("workflow_dispatch"));
  assert.ok(workflow.includes("vars.AIVANTA_E2E_BASE_URL"));
  assert.ok(workflow.includes("secrets.AIVANTA_E2E_EMAIL"));
  assert.ok(workflow.includes("secrets.AIVANTA_E2E_PASSWORD"));
  assert.ok(workflow.includes("cancel-in-progress: false"));
  assert.ok(workflow.includes("getCombinedStatusForRef"));
  assert.ok(workflow.includes('status.context === "Vercel"'));
  assert.ok(workflow.includes("statuses: read"));
  assert.ok(!workflow.includes("id-token: write"));
  assert.ok(!workflow.includes("VERCEL_TRUSTED_OIDC_TOKEN"));
  assert.ok(!stagingHelper.includes("VERCEL_TRUSTED_OIDC_TOKEN"));
  assert.ok(!stagingHelper.includes("x-vercel-trusted-oidc-idp-token"));

  assert.ok(spec.includes('target.protocol !== "https:"') || spec.includes("getStagingTarget()"));
  assert.ok(spec.includes("dryRun: true"));
  assert.ok(spec.includes("sideEffectsPerformed).toBe(false)"));
  assert.ok(spec.includes("activation.status()).toBe(503)"));
  assert.ok(spec.includes("Live execution is disabled by the server"));
  assert.ok(spec.includes("stillDraft.status()).toBe(200)"));
  assert.ok(spec.includes('workflow.status).toBe("draft")'));
  assert.ok(!spec.includes("VERCEL_TRUSTED_OIDC_TOKEN"));
  assert.ok(!spec.includes("AIVANTA_LIVE_EXECUTION_ENABLED"));
});
