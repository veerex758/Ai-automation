import { mkdir, writeFile } from "node:fs/promises";
import { test, expect, type Page } from "@playwright/test";

const baseUrl = process.env.AIVANTA_E2E_BASE_URL;
test.skip(!baseUrl, "Set AIVANTA_E2E_BASE_URL to run authenticated staging E2E.");

const recognizedRunId = "51000000-0000-4000-8000-000000000001";
const unknownRunId = "51000000-0000-4000-8000-000000000002";

function redact(value: string) {
  for (const [secret, replacement] of [
    [process.env.AIVANTA_E2E_EMAIL, "[REDACTED_EMAIL]"],
    [process.env.AIVANTA_E2E_PASSWORD, "[REDACTED_PASSWORD]"],
    [process.env.VERCEL_TRUSTED_OIDC_TOKEN, "[REDACTED_OIDC_TOKEN]"],
  ] as Array<[string | undefined, string]>) {
    if (secret) value = value.split(secret).join(replacement);
  }
  return value;
}

async function openAssistant(page: Page) {
  const email = process.env.AIVANTA_E2E_EMAIL;
  const password = process.env.AIVANTA_E2E_PASSWORD;
  if (!email || !password) throw new Error("AIVANTA_E2E_EMAIL and AIVANTA_E2E_PASSWORD are required.");

  const target = new URL(baseUrl!);
  const host = target.hostname.toLowerCase();
  const isPreview = host.includes("staging") || host.includes("preview")
    || (host.includes("-git-") && !host.includes("-git-main-"));
  if (target.protocol !== "https:" || !isPreview) {
    throw new Error("AI Operations acceptance tests may target only an HTTPS staging/preview deployment.");
  }

  const oidcToken = process.env.VERCEL_TRUSTED_OIDC_TOKEN;
  const trustedHeaders: Record<string, string> = oidcToken
    ? { "x-vercel-trusted-oidc-idp-token": oidcToken }
    : {};

  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin === target.origin && oidcToken) {
      await route.continue({
        headers: {
          ...route.request().headers(),
          "x-vercel-trusted-oidc-idp-token": oidcToken,
        },
      });
    } else {
      await route.continue();
    }
  });

  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\/|$)/, { timeout: 30_000 });
  await page.goto("/dashboard/ai-assistant");
  await expect(page.getByRole("heading", { name: "Describe it. Rexnora builds the draft." })).toBeVisible();
  return { api: page.context().request, trustedHeaders };
}

function readyDraftResponse() {
  return {
    status: "ready",
    saved: false,
    executed: false,
    definition: {
      version: 1,
      nodes: [
        {
          id: "manual-trigger",
          type: "trigger",
          title: "Manual trigger",
          description: "Start the workflow manually.",
          settings: { event: "manual" },
        },
        {
          id: "gmail-list",
          type: "action",
          title: "List Gmail messages",
          description: "Read matching message metadata.",
          settings: {},
        },
      ],
      edges: [{ id: "manual-to-gmail", source: "manual-trigger", target: "gmail-list", label: "next" }],
    },
    registrySteps: [
      { id: "manual-trigger", nodeId: "manual", operationId: "start", kind: "trigger", input: {} },
      { id: "gmail-list", nodeId: "gmail", operationId: "list_messages", kind: "action", input: { query: "is:unread", maxResults: 10 } },
    ],
    summary: "Read unread Gmail messages after an explicit manual start.",
  };
}

async function mockEmptyGoogleConnections(page: Page) {
  await page.route("**/api/integrations/google/connections", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ connections: [] }) });
    } else {
      await route.continue();
    }
  });
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  await mkdir(testInfo.outputDir, { recursive: true });
  const details = testInfo.errors.map((entry) => redact(entry.message ?? "Unknown test failure")).join("\n\n");
  await writeFile(
    testInfo.outputPath("error-context.md"),
    [
      "# AI Operations Assistant acceptance failure",
      "",
      "- Test: " + testInfo.title,
      "- Status: " + testInfo.status,
      "- URL: " + redact(page.url()),
      "",
      "## Sanitized error",
      "",
      "~~~text",
      details || "No error message was provided.",
      "~~~",
      "",
    ].join("\n"),
    "utf8",
  );
  try {
    await page.screenshot({
      path: testInfo.outputPath("test-failed.png"),
      fullPage: true,
      timeout: 10_000,
      mask: [page.locator('input[type="email"]'), page.locator('input[type="password"]')],
    });
  } catch {
    // Keep the sanitized error context even if the browser has already closed.
  }
});

test("AI-generated workflow draft saves, reloads, and remains inactive", async ({ page }) => {
  const { api, trustedHeaders } = await openAssistant(page);
  let workflowId: string | undefined;
  await mockEmptyGoogleConnections(page);
  await page.route("**/api/ai/generate-workflow", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(readyDraftResponse()) });
    } else {
      await route.continue();
    }
  });

  try {
    const prompt = "When I receive a Gmail message, list unread messages.";
    await page.getByLabel("Your message").fill(prompt);
    await page.getByRole("button", { name: /Send message/ }).click();
    await expect(page.getByRole("heading", { name: "Review your draft" })).toBeVisible();
    await expect(page.getByText("DRAFT · NOT ACTIVE")).toBeVisible();
    await expect(page.getByText("Draft generated in memory. It has not been saved, activated or executed.")).toBeVisible();

    await page.getByRole("button", { name: /Save draft & edit workflow/ }).click();
    await expect(page).toHaveURL(/\/dashboard\/workflows\/[0-9a-f-]{36}$/i, { timeout: 30_000 });
    workflowId = page.url().split("/").pop();
    expect(workflowId).toMatch(/^[0-9a-f-]{36}$/i);

    const readSavedDraft = async () => {
      const response = await api.get("/api/workflows/" + workflowId + "/definition", { headers: trustedHeaders });
      expect(response.status()).toBe(200);
      const payload = await response.json();
      expect(payload.workflow.status).toBe("draft");
      expect(payload.definition.nodes.some((node: { registryNodeId?: string }) => node.registryNodeId === "gmail")).toBe(true);
      return payload;
    };

    const firstRead = await readSavedDraft();
    const workflowName = firstRead.workflow.name;
    await page.reload();
    await expect(page.getByRole("heading", { name: workflowName })).toBeVisible();
    const afterReload = await readSavedDraft();
    expect(afterReload.workflow.status).toBe("draft");
  } finally {
    if (workflowId) {
      const removed = await api.delete("/api/workflows/" + workflowId, { headers: trustedHeaders });
      expect([200, 404]).toContain(removed.status());
    }
  }
});

test("underspecified requests receive bounded clarification and carry the answer into the next turn", async ({ page }) => {
  await openAssistant(page);
  const prompts: string[] = [];
  let saveAttempts = 0;
  const questions = [
    "What event should start the workflow?",
    "Which application should receive the result?",
  ];

  await page.route("**/api/workflows", async (route) => {
    if (route.request().method() === "POST") {
      saveAttempts += 1;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Unexpected draft save." }) });
    } else {
      await route.continue();
    }
  });
  await page.route("**/api/ai/generate-workflow", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const requestBody = JSON.parse(route.request().postData() || "{}") as { prompt?: unknown };
    prompts.push(typeof requestBody.prompt === "string" ? requestBody.prompt : "");
    const question = prompts.length === 1 ? questions[0] : "Which Gmail mailbox should Rexnora read?";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "needs_clarification",
        clarificationQuestions: [question],
        saved: false,
        executed: false,
        rexnoraCreditCharged: false,
        message: "More detail is needed before a safe draft can be created.",
      }),
    });
  });

  await page.getByLabel("Your message").fill("Help me automate my business.");
  await page.getByRole("button", { name: /Send message/ }).click();
  await expect(page.getByText(/Before I prepare the draft, I need to confirm a detail/)).toBeVisible();
  await expect(page.getByText(/No Rexnora generation credit was consumed for this clarification turn/)).toBeVisible();
  await expect(page.getByText(questions[0])).toBeVisible();
  await expect(page.getByRole("heading", { name: "Review your draft" })).toHaveCount(0);

  await page.getByLabel("Your message").fill("Start from my Gmail inbox.");
  await page.getByRole("button", { name: /Send message/ }).click();
  await expect(page.getByText("Which Gmail mailbox should Rexnora read?")).toBeVisible();
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("Rexnora clarification:");
  expect(prompts[1]).toContain(questions[0]);
  expect(prompts[1]).toContain('User: "Start from my Gmail inbox."');
  expect(saveAttempts).toBe(0);
});

test("missing Gmail connection hands off to setup and preserves a return path to the saved draft", async ({ page }) => {
  const { api, trustedHeaders } = await openAssistant(page);
  let workflowId: string | undefined;
  await mockEmptyGoogleConnections(page);
  await page.route("**/api/ai/generate-workflow", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(readyDraftResponse()) });
    } else {
      await route.continue();
    }
  });

  try {
    await page.getByLabel("Your message").fill("When I receive a Gmail message, list unread messages.");
    await page.getByRole("button", { name: /Send message/ }).click();
    await expect(page.getByRole("heading", { name: "Review your draft" })).toBeVisible();
    await expect(page.getByText("Missing integrations")).toBeVisible();
    await expect(page.getByText("Gmail")).toBeVisible();
    await page.getByRole("button", { name: /Save draft & connect/ }).click();
    await expect(page).toHaveURL(/\/dashboard\/connections\?.*googleProduct=gmail/);
    await expect(page.getByRole("heading", { name: "Connect Gmail" })).toBeVisible();

    const returnLink = page.getByRole("link", { name: /Return to your workflow/ });
    const href = await returnLink.getAttribute("href");
    expect(href).toMatch(/^\/dashboard\/workflows\/[0-9a-f-]{36}$/i);
    workflowId = href!.split("/").pop();
    await returnLink.click();
    await expect(page).toHaveURL(/\/dashboard\/workflows\/[0-9a-f-]{36}$/i);
    const response = await api.get("/api/workflows/" + workflowId + "/definition", { headers: trustedHeaders });
    expect(response.status()).toBe(200);
    expect((await response.json()).workflow.status).toBe("draft");
  } finally {
    if (workflowId) {
      const removed = await api.delete("/api/workflows/" + workflowId, { headers: trustedHeaders });
      expect([200, 404]).toContain(removed.status());
    }
  }
});

test("execution monitor loads real workspace-scoped activity and refreshes it on demand", async ({ page }) => {
  const { api, trustedHeaders } = await openAssistant(page);
  const initialActivity = page.waitForResponse((response) =>
    response.url().endsWith("/api/activity") && response.request().method() === "GET",
  );
  await page.reload();
  const response = await initialActivity;
  expect(response.status()).toBe(200);
  const payload = await response.json();
  expect(payload.workspace?.id).toMatch(/^[0-9a-f-]{36}$/i);
  expect(payload.limit).toBe(50);
  expect(Array.isArray(payload.runs)).toBe(true);
  for (const run of payload.runs) {
    expect("error_message" in run).toBe(false);
    expect("result" in run).toBe(false);
    expect("input" in run).toBe(false);
  }

  await expect(page.getByRole("heading", { name: "Recent run health" })).toBeVisible();
  const refreshResponse = page.waitForResponse((item) =>
    item.url().endsWith("/api/activity") && item.request().method() === "GET",
  );
  await page.getByRole("button", { name: "Refresh" }).click();
  const refreshed = await refreshResponse;
  expect(refreshed.status()).toBe(200);
  const refreshedPayload = await refreshed.json();
  expect(refreshedPayload.workspace.id).toBe(payload.workspace.id);
  expect(refreshedPayload.limit).toBe(50);
  // The authenticated workspace metadata is returned by the server-side scoped query.
  const confirmation = await api.get("/api/activity", { headers: trustedHeaders });
  expect(confirmation.status()).toBe(200);
  expect((await confirmation.json()).workspace.id).toBe(payload.workspace.id);
});

test("recognized and unknown failures show safe guidance without provider payloads or stack traces", async ({ page }) => {
  await openAssistant(page);
  const recognizedTitle = "The provider is temporarily unavailable";
  const recognizedSummary = "The connected service did not respond before Rexnora's timeout.";
  const unknownTitle = "Rexnora could not complete this run";
  const unknownSummary = "The failed step has no recognized diagnostic. Raw provider output is withheld.";
  const rawSecret = "sk-probe-secret-must-not-render";
  const rawProviderText = "Bearer raw-provider-message-must-not-render";
  const rawStack = "provider-adapter.ts:99 must-not-render";

  await page.route("**/api/activity", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        workspace: { id: "52000000-0000-4000-8000-000000000001", name: "Acceptance workspace" },
        limit: 50,
        runs: [
          {
            id: recognizedRunId,
            workflowName: "Recognized provider timeout fixture",
            status: "failed",
            createdAt: "2026-12-07T10:00:00.000Z",
            error_message: rawSecret + " " + rawProviderText,
            failure: {
              title: recognizedTitle,
              summary: recognizedSummary,
              recommendedAction: "Check provider status and confirm that no external action completed before retrying.",
              stepTitle: "List Gmail messages",
            },
          },
          {
            id: unknownRunId,
            workflowName: "Unknown failure fixture",
            status: "failed",
            createdAt: "2026-12-07T10:01:00.000Z",
            raw_provider_text: rawProviderText,
            stack: rawStack,
            failure: {
              title: unknownTitle,
              summary: unknownSummary,
              recommendedAction: "Inspect the failed step, its connection, required inputs, and approval before retrying.",
              stepTitle: "Read CRM record",
            },
          },
        ],
      }),
    });
  });
  await page.route("**/api/activity/*", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const recognized = id === recognizedRunId;
    const run = recognized
      ? {
          id,
          workflowId: "53000000-0000-4000-8000-000000000001",
          workflowName: "Recognized provider timeout fixture",
          mode: "dry_run",
          status: "failed",
          workflowVersion: 1,
          startedAt: "2026-12-07T10:00:00.000Z",
          completedAt: "2026-12-07T10:00:02.000Z",
          createdAt: "2026-12-07T10:00:00.000Z",
          durationMs: 2000,
          error_message: rawSecret,
          provider_payload: rawProviderText,
          failure: {
            title: recognizedTitle,
            summary: recognizedSummary,
            recommendedAction: "Check provider status and confirm that no external action completed before retrying.",
            stepTitle: "List Gmail messages",
          },
        }
      : {
          id,
          workflowId: "53000000-0000-4000-8000-000000000002",
          workflowName: "Unknown failure fixture",
          mode: "dry_run",
          status: "failed",
          workflowVersion: 1,
          startedAt: "2026-12-07T10:01:00.000Z",
          completedAt: "2026-12-07T10:01:02.000Z",
          createdAt: "2026-12-07T10:01:00.000Z",
          durationMs: 2000,
          raw_provider_text: rawProviderText,
          stack: rawStack,
          failure: {
            title: unknownTitle,
            summary: unknownSummary,
            recommendedAction: "Inspect the failed step, its connection, required inputs, and approval before retrying.",
            stepTitle: "Read CRM record",
          },
        };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        run,
        steps: [{
          id: "54000000-0000-4000-8000-000000000001",
          stepId: "gmail-list",
          position: 1,
          type: "action",
          title: "List Gmail messages",
          status: "failed",
          startedAt: null,
          completedAt: null,
          result: rawProviderText,
          input: rawSecret,
        }],
      }),
    });
  });

  await page.reload();
  await expect(page.getByText(recognizedSummary)).toBeVisible();
  await expect(page.getByText(unknownSummary)).toBeVisible();
  await expect(page.getByText(rawSecret)).toHaveCount(0);
  await expect(page.getByText(rawProviderText)).toHaveCount(0);
  await expect(page.getByText(rawStack)).toHaveCount(0);

  await page.getByRole("link", { name: /View diagnosis/ }).first().click();
  await expect(page.getByRole("heading", { name: recognizedTitle })).toBeVisible();
  await expect(page.getByText(recognizedSummary)).toBeVisible();
  await expect(page.getByText(rawSecret)).toHaveCount(0);
  await expect(page.getByText(rawProviderText)).toHaveCount(0);

  await page.goto("/dashboard/ai-assistant");
  await expect(page.getByRole("heading", { name: "Recent run health" })).toBeVisible();
  await page.getByRole("link", { name: /View diagnosis/ }).nth(1).click();
  await expect(page.getByRole("heading", { name: unknownTitle })).toBeVisible();
  await expect(page.getByText(unknownSummary)).toBeVisible();
  await expect(page.getByText(rawSecret)).toHaveCount(0);
  await expect(page.getByText(rawProviderText)).toHaveCount(0);
  await expect(page.getByText(rawStack)).toHaveCount(0);
});
