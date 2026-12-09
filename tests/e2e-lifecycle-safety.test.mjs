import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("workflow lifecycle E2E runs automatically on the canonical staging branch and remains dry-run safe", async () => {
  const workflow = await readFile(new URL("../.github/workflows/workflow-lifecycle-e2e.yml", import.meta.url), "utf8");
  const spec = await readFile(new URL("../e2e/workflow-lifecycle.spec.ts", import.meta.url), "utf8");

  assert.match(workflow, /on:\\s*\\n\\s+push:\\s*\\n\\s+branches:\\s*\\n\\s+- integration\\/saas-core-stage3-realestate-20261123/);
  assert.doesNotMatch(workflow, /workflow_dispatch/);
  assert.match(workflow, /vars\\.AIVANTA_E2E_BASE_URL/);
  assert.match(workflow, /secrets\\.AIVANTA_E2E_EMAIL/);
  assert.match(workflow, /secrets\\.AIVANTA_E2E_PASSWORD/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /getCombinedStatusForRef/);
  assert.match(workflow, /status\\.context === "Vercel"/);
  assert.match(workflow, /statuses: read/);
  assert.match(spec, /target\\.protocol !== "https:"/);
  assert.match(spec, /dryRun: true/);
  assert.match(spec, /sideEffectsPerformed\\)\\.toBe\\(false\\)/);
  assert.match(spec, /activation\\.status\\(\\)\\)\\.toBe\\(503\\)/);
  assert.match(spec, /Live execution is disabled by the server/);
  assert.match(spec, /stillDraft\\.status\\(\\)\\)\\.toBe\\(200\\)/);
  assert.match(spec, /workflow\\.status\\)\\.toBe\\("draft"\\)/);
  assert.doesNotMatch(spec, /AIVANTA_LIVE_EXECUTION_ENABLED/);
});
