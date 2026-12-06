import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../app/api/agents/[agentId]/runs/route.ts", import.meta.url), "utf8");
const workspaceGateway = readFileSync(new URL("../lib/ai/workspace-gateway.ts", import.meta.url), "utf8");
const provider = readFileSync(new URL("../lib/ai/providers/gemini.ts", import.meta.url), "utf8");

test("agent runs use the workspace gateway and do not construct provider URLs or expose API keys", () => {
  assert.match(route, /createWorkspaceAIGateway/);
  assert.match(workspaceGateway, /buildWorkspaceAIProviderEnvironment/);
  assert.match(workspaceGateway, /billingMode === "byok"/);
  assert.doesNotMatch(route, /generativelanguage\.googleapis\.com/);
  assert.doesNotMatch(route, /x-goog-api-key/);
  assert.doesNotMatch(route, /GEMINI_API_KEY\s*\|\|/);
});

test("the Gemini adapter sends its server-side key in an authorization header, never in a query parameter", () => {
  assert.match(provider, /Authorization:\s*"Bearer "\s*\+\s*apiKey/);
  assert.doesNotMatch(provider, /[?&]key=\$\{?apiKey/);
  assert.doesNotMatch(provider, /encodeURIComponent\(apiKey\)/);
});
