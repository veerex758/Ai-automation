import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/ai/generate-workflow/route.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/dashboard/playbooks/new/page.tsx", import.meta.url), "utf8");

test("AI generation diagnostics expose only normalized provider rejection fields", () => {
  assert.match(route, /providerParam: errorRecord\.providerParam/);
  assert.match(route, /providerMessageCategory: errorRecord\.providerMessageCategory/);
  assert.match(route, /providerMessageCode: errorRecord\.providerMessageCode/);
  assert.match(route, /providerMessage: sanitizeProviderMessage/);
  assert.doesNotMatch(route, /providerMessage: errorRecord\.providerMessage\s*[,}]/);
});

test("Playbook generation diagnostics validate and bound response validation issues", () => {
  assert.match(page, /failure\.validationIssues\.slice\(0, 8\)/);
  assert.match(page, /issue\.path !== "string" \|\| !\/\^\[A-Za-z0-9_\.\-\]\{1,120\}\$\//);
  assert.match(page, /issue\.code !== "string" \|\| !\/\^\[A-Za-z0-9_\]\{1,60\}\$\//);
  assert.match(page, /validationIssues\\?:\\s*GenerationValidationIssue\\[\\]/);
});

test("Playbook error UI renders provider parameter and workflow validator findings", () => {
  assert.match(page, /Rejected parameter/);
  assert.match(page, /Provider rejection category/);
  assert.match(page, /Provider rejection code/);
  assert.match(page, /Workflow validation findings/);
  assert.match(page, /\{issue\.path\}: \{issue\.code\}/);
});

test("diagnostics do not render request bodies, prompts or credentials", () => {
  assert.doesNotMatch(page, /<dt>Prompt<\/dt>|<dt>API key<\/dt>|<dt>Authorization<\/dt>/i);
});
