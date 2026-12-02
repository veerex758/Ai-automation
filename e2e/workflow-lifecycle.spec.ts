import { mkdir, writeFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";

const baseUrl = process.env.AIVANTA_E2E_BASE_URL;
test.skip(!baseUrl, "Set AIVANTA_E2E_BASE_URL to run authenticated staging E2E.");

function redact(value: string) {
  const email = process.env.AIVANTA_E2E_EMAIL;
  const password = process.env.AIVANTA_E2E_PASSWORD;
  const oidcToken = process.env.VERCEL_TRUSTED_OIDC_TOKEN;
  let safe = value;
  if (email) safe = safe.split(email).join("[REDACTED_EMAIL]");
  if (password) safe = safe.split(password).join("[REDACTED_PASSWORD]");
  if (oidcToken) safe = safe.split(oidcToken).join("[REDACTED_OIDC_TOKEN]");
  return safe;
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  await mkdir(testInfo.outputDir, { recursive: true });
  const details = testInfo.errors.map((entry) => redact(entry.message ?? "Unknown test failure")).join("\n\n");
  await writeFile(
    testInfo.outputPath("error-context.md"),
    [
      "# Authenticated workflow lifecycle E2E failure",
      "",
      `- Test: ${testInfo.title}`,
      `- Status: ${testInfo.status}`,
      `- URL: ${redact(page.url())}`,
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
      mask: [
        page.locator('input[type="email"]'),
        page.locator('input[type="password"]'),
      ],
    });
  } catch {
    // Keep the sanitized error context even if the browser has already closed.
  }
});

test("authenticated workflow draft save, reload, validate, dry-run and activation gate", async ({ page }, testInfo) => {
  const email = process.env.AIVANTA_E2E_EMAIL;
  const password = process.env.AIVANTA_E2E_PASSWORD;
  if (!email || !password) throw new Error("AIVANTA_E2E_EMAIL and AIVANTA_E2E_PASSWORD are required when the E2E base URL is configured.");

  const target = new URL(baseUrl!);
  const host = target.hostname.toLowerCase();
  const isPreview = host.includes("staging") || host.includes("preview") || (host.includes("-git-") && !host.includes("-git-main-"));
  if (target.protocol !== "https:" || !isPreview) {
    throw new Error("Authenticated E2E tests may target only an HTTPS staging/preview deployment, never production.");
  }

  const api = page.context().request;
  const oidcToken = process.env.VERCEL_TRUSTED_OIDC_TOKEN;
  const trustedHeaders: Record<string, string> = oidcToken ? { "x-vercel-trusted-oidc-idp-token": oidcToken } : {};
  let workflowId: string | undefined;
  let traceStarted = false;
  try {
    // Attach the short-lived token only to requests for the staging origin.
    await page.route("**/*", async (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.origin === target.origin && oidcToken) {
        await route.continue({ headers: { ...route.request().headers(), "x-vercel-trusted-oidc-idp-token": oidcToken } });
      } else {
        await route.continue();
      }
    });
    await page.goto("/login");
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in to workspace" }).click();
    await expect(page).toHaveURL(/\/dashboard(?:\/|$)/, { timeout: 30_000 });

    // Start trace collection only after successful authentication. The trace
    // sanitizer strips headers, cookies, request bodies and token-like fields.
    await page.context().tracing.start({
      title: "Authenticated workflow lifecycle (post-login)",
      screenshots: true,
      snapshots: true,
      sources: false,
    });
    traceStarted = true;

    const name = `E2E draft ${Date.now()}`;
    const definition = {
      version: 1,
      nodes: [{
        id: "manual-trigger",
        type: "trigger",
        title: "Manual trigger",
        description: "Start the workflow manually.",
        settings: { event: "manual" },
      }],
      // Registry-backed workflow creation requires an explicit connection list,
      // including an empty list for a single-node manual-trigger workflow.
      edges: [],
    };
    const registrySteps = [{
      id: "manual-trigger",
      nodeId: "manual",
      operationId: "start",
      kind: "trigger",
      input: {},
    }];
    const created = await api.post("/api/workflows", {
      data: { name, description: "Authenticated lifecycle E2E draft.", status: "draft", definition, registrySteps },
      headers: trustedHeaders,
    });
    const createdBody = await created.json();
    expect(created.status(), typeof createdBody.error === "string" ? createdBody.error : "Workflow creation must return 201.").toBe(201);
    workflowId = createdBody.workflow.id;
    expect(workflowId).toBeTruthy();
    expect(createdBody.workflow.status).toBe("Draft");

    const saved = await api.patch(`/api/workflows/${workflowId}/definition`, {
      data: { definition, registrySteps },
      headers: trustedHeaders,
    });
    expect(saved.status()).toBe(200);
    expect((await saved.json()).success).toBe(true);

    const reloaded = await api.get(`/api/workflows/${workflowId}/definition`, { headers: trustedHeaders });
    expect(reloaded.status()).toBe(200);
    const reloadedBody = await reloaded.json();
    expect(reloadedBody.definition.nodes[0].registryNodeId).toBe("manual");
    expect(reloadedBody.definition.nodes[0].registryOperationId).toBe("start");

    const validation = await api.post(`/api/workflows/${workflowId}/definition`, { data: { definition }, headers: trustedHeaders });
    expect(validation.status()).toBe(200);
    expect((await validation.json()).valid).toBe(true);

    const dryRun = await api.post(`/api/workflows/${workflowId}/registry-run`, { data: { dryRun: true }, headers: trustedHeaders });
    expect(dryRun.status()).toBe(201);
    const dryRunBody = await dryRun.json();
    expect(dryRunBody.run.status).toBe("succeeded");
    expect(dryRunBody.run.mode).toBe("dry_run");
    expect(dryRunBody.sideEffectsPerformed).toBe(false);

    const activation = await api.patch(`/api/workflows/${workflowId}`, { data: { status: "active" }, headers: trustedHeaders });
    expect(activation.status()).toBe(503);
    const activationBody = await activation.json();
    expect(activationBody.error).toBe("Live execution is disabled by the server. The workflow was not activated.");
    const stillDraft = await api.get(`/api/workflows/${workflowId}/definition`, { headers: trustedHeaders });
    expect(stillDraft.status()).toBe(200);
    expect((await stillDraft.json()).workflow.status).toBe("draft");
  } finally {
    try {
      if (workflowId) {
        const removed = await api.delete(`/api/workflows/${workflowId}`, { headers: trustedHeaders });
        expect([200, 404]).toContain(removed.status());
      }
    } finally {
      if (traceStarted) {
        if (testInfo.status !== testInfo.expectedStatus) {
          const tracePath = testInfo.outputPath("trace.zip");
          await page.context().tracing.stop({ path: tracePath });
          await testInfo.attach("trace", { path: tracePath, contentType: "application/zip" });
        } else {
          await page.context().tracing.stop();
        }
      }
    }
  }
});
