import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

test.skip(
  !process.env.AIVANTA_E2E_BASE_URL
    || !process.env.AIVANTA_E2E_EMAIL
    || !process.env.AIVANTA_E2E_PASSWORD,
  "Set the staging URL and dedicated E2E account credentials to run authenticated workspace journeys.",
);

function redact(value: string): string {
  for (const [secret, replacement] of [
    [process.env.AIVANTA_E2E_EMAIL, "[REDACTED_EMAIL]"],
    [process.env.AIVANTA_E2E_PASSWORD, "[REDACTED_PASSWORD]"],
  ] as Array<[string | undefined, string]>) {
    if (secret) value = value.split(secret).join(replacement);
  }
  return value.replace(
    /([?&](?:access_token|refresh_token|token|api_key|key|secret|code|auth)=)[^&#\s]*/gi,
    "$1[REDACTED]",
  );
}

async function signIn(page: Page): Promise<void> {
  const email = process.env.AIVANTA_E2E_EMAIL;
  const password = process.env.AIVANTA_E2E_PASSWORD;
  if (!email || !password) {
    throw new Error("Authenticated workspace tests require a dedicated staging E2E account.");
  }

  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in to workspace" }).click();
  await expect(page).toHaveURL(/\/dashboard(?:\/|$)/, { timeout: 30_000 });
}

async function captureSafeFailure(page: Page, testInfo: TestInfo): Promise<void> {
  if (testInfo.status === testInfo.expectedStatus) return;

  await mkdir(testInfo.outputDir, { recursive: true });
  const errors = testInfo.errors
    .map((entry) => redact(entry.message ?? "Unknown test failure"))
    .join("\n\n");

  await writeFile(
    testInfo.outputPath("workspace-error-context.md"),
    [
      "# Authenticated Rexnora workspace journey failure",
      "",
      `- Test: ${testInfo.title}`,
      `- Status: ${testInfo.status}`,
      `- URL: ${redact(page.url())}`,
      "",
      "## Sanitized error",
      "",
      "```text",
      errors || "No error message was provided.",
      "```",
      "",
    ].join("\n"),
    "utf8",
  );
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test.afterEach(async ({ page }, testInfo) => {
  await captureSafeFailure(page, testInfo);
});

test("conversational AI builder accepts a prompt without generating until submission", async ({ page }) => {
  await page.goto("/dashboard/ai-assistant");
  await expect(
    page.getByRole("heading", { name: "Describe it. Rexnora builds the draft." }),
  ).toBeVisible();

  const prompt = page.getByLabel("Your message");
  const send = page.getByRole("button", { name: /send message/i });
  await expect(prompt).toBeVisible();
  await expect(send).toBeDisabled();

  await prompt.fill("When a new estimate request arrives, prepare a staff review task.");
  await expect(send).toBeEnabled();

  // Intentionally do not submit: this test must not consume AI credits or call a provider.
});

test("Playbook setup exposes its outcome editor without generating a draft", async ({ page }) => {
  await page.goto("/dashboard/playbooks/new");
  await expect(
    page.getByRole("heading", { name: "What outcome should Rexnora handle?" }),
  ).toBeVisible();

  const outcome = page.getByLabel("What should Rexnora achieve?");
  await expect(outcome).toBeVisible();
  await expect(outcome).toHaveAttribute("maxlength", "240");
  await expect(
    page.getByRole("button", { name: /create full starter draft/i }),
  ).toBeEnabled();

  // Intentionally do not submit: generation, credit settlement and draft creation are out of scope.
});

test("core workspace modules remain reachable after authentication", async ({ page }) => {
  const modules = [
    { label: "Playbooks", path: "/dashboard/playbooks", heading: "Your Playbooks" },
    { label: "AI agents", path: "/dashboard/agents", heading: "AI Agents" },
    { label: "Integrations", path: "/dashboard/integrations", heading: "Integrations" },
    { label: "Business requests", path: "/dashboard/business-requests", heading: /Business requests\./ },
    { label: "Decision inbox", path: "/dashboard/decisions", heading: /Decision inbox\./ },
    { label: "Billing", path: "/dashboard/billing", heading: "Plan & usage" },
  ];

  for (const workspaceModule of modules) {
    const navigation = page.getByRole("navigation", { name: "Workspace navigation" });
    // Sidebar links include decorative icon glyphs, so match their visible label as text.
    const link = navigation.getByRole("link").filter({ hasText: workspaceModule.label });
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAttribute("href", workspaceModule.path);
    await link.click();

    await expect.poll(() => new URL(page.url()).pathname).toBe(workspaceModule.path);
    await expect(navigation).toBeVisible();
    await expect(page.getByRole("heading", { name: workspaceModule.heading })).toBeVisible();
  }
});

test("Home Services inbox can safely test a saved draft without enabling live dispatch", async ({ page }) => {
  const requestId = "ee110000-0000-4000-8000-000000000101";
  const workflowId = "ee110000-0000-4000-8000-000000000202";
  let dispatchBody: unknown;

  await page.route("**/api/business-requests?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        total: 1,
        offset: 0,
        limit: 50,
        workspace: { id: "ee110000-0000-4000-8000-000000000001", name: "E2E workspace" },
        requests: [{
          id: requestId,
          industry: "home_services",
          request_type: "service_request",
          source: "manual",
          customer_name: "Rexnora E2E Plumbing Request",
          email: null,
          phone: null,
          contact_preference: "email",
          consent_status: "unknown",
          consent_at: null,
          consent_text: null,
          requested_service: "plumbing",
          urgency: "standard",
          service_area: "Ikeja",
          request_summary: "Synthetic E2E request; no customer record.",
          preferred_appointment_at: null,
          status: "new",
          workflow_run_id: null,
          created_at: "2026-12-09T10:00:00.000Z",
          updated_at: "2026-12-09T10:00:00.000Z",
        }],
      }),
    });
  });

  await page.route("**/api/workflows", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        workflows: [{
          id: workflowId,
          name: "Home Services E2E Draft",
          description: "Mocked approval-first draft for UI acceptance.",
          status: "Draft",
        }],
      }),
    });
  });

  await page.route(`**/api/business-requests/${requestId}/dispatch`, async (route) => {
    dispatchBody = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        status: "queued",
        runId: "ee110000-0000-4000-8000-000000000303",
        jobId: "ee110000-0000-4000-8000-000000000404",
        duplicate: false,
        mode: "dry_run",
      }),
    });
  });

  await page.goto("/dashboard/business-requests");
  const card = page.locator(".br-request-card").filter({ hasText: "Rexnora E2E Plumbing Request" });
  await expect(card).toBeVisible();
  await expect(card.getByLabel("Workflow to test")).toHaveValue(workflowId);
  await expect(card.getByRole("button", { name: "Test safely" })).toBeEnabled();
  await expect(card.getByRole("button", { name: "Activate before live use" })).toBeDisabled();

  await card.getByRole("button", { name: "Test safely" }).click();
  await expect(page.getByText("Safe test queued. The saved workflow is simulated; no external provider actions will run.")).toBeVisible();
  expect(dispatchBody).toEqual({ workflowId, mode: "dry_run" });
  // The request and workflow APIs are mocked: no staging records, jobs or provider calls are created.
});

test("Private Clinic inbox safely tests an administrative draft without exposing patient details", async ({ page }) => {
  const requestId = "ee220000-0000-4000-8000-000000000101";
  const workflowId = "ee220000-0000-4000-8000-000000000202";
  let dispatchBody: unknown;

  await page.route("**/api/business-requests?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        total: 1,
        offset: 0,
        limit: 50,
        workspace: { id: "ee220000-0000-4000-8000-000000000001", name: "E2E workspace" },
        requests: [{
          id: requestId,
          industry: "private_clinic",
          request_type: "appointment_request",
          source: "manual",
          customer_name: "Rexnora E2E Clinic Request",
          email: null,
          phone: null,
          contact_preference: "email",
          consent_status: "unknown",
          consent_at: null,
          consent_text: null,
          requested_service: "dental",
          urgency: null,
          service_area: null,
          request_summary: null,
          preferred_appointment_at: "2027-01-12T10:00:00.000Z",
          status: "new",
          workflow_run_id: null,
          created_at: "2026-12-09T10:00:00.000Z",
          updated_at: "2026-12-09T10:00:00.000Z",
        }],
      }),
    });
  });

  await page.route("**/api/workflows", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        workflows: [{
          id: workflowId,
          name: "Private Clinic E2E Draft",
          description: "Mocked administrative approval-first draft for UI acceptance.",
          status: "Draft",
        }],
      }),
    });
  });

  await page.route(`**/api/business-requests/${requestId}/dispatch`, async (route) => {
    dispatchBody = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        status: "queued",
        runId: "ee220000-0000-4000-8000-000000000303",
        jobId: "ee220000-0000-4000-8000-000000000404",
        duplicate: false,
        mode: "dry_run",
      }),
    });
  });

  await page.goto("/dashboard/business-requests");
  const card = page.locator(".br-request-card").filter({ hasText: "Rexnora E2E Clinic Request" });
  await expect(card).toBeVisible();
  await expect(card.getByText("PRIVATE CLINIC")).toBeVisible();
  await expect(card.getByText(/Requested time:/)).toBeVisible();
  await expect(card.getByLabel("Workflow to test")).toHaveValue(workflowId);
  await expect(card.getByRole("button", { name: "Test safely" })).toBeEnabled();
  await expect(card.getByRole("button", { name: "Activate before live use" })).toBeDisabled();
  await expect(card.getByText(/No patient contact, clinical assessment or booking confirmation is enabled/)).toBeVisible();

  await card.getByRole("button", { name: "Test safely" }).click();
  await expect(page.getByText("Safe test queued. The saved workflow is simulated; no AI provider or external integration step is called.")).toBeVisible();
  expect(dispatchBody).toEqual({ workflowId, mode: "dry_run" });
  // All request/workflow/dispatch endpoints are mocked; no synthetic patient row or provider call is created.
});
