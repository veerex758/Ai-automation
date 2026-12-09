import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { attachPreviewAccess, getStagingTarget } from "./helpers/staging";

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
    [process.env.VERCEL_TRUSTED_OIDC_TOKEN, "[REDACTED_OIDC_TOKEN]"],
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
  const target = getStagingTarget();
  await attachPreviewAccess(page, target);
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

  for (const module of modules) {
    const navigation = page.getByRole("navigation", { name: "Workspace navigation" });
    const labelSuffix = new RegExp(`${module.label.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\const link = navigation.getByRole("link", { name: module.label, exact: true });")}import { mkdir, writeFile } from "node:fs/promises";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { attachPreviewAccess, getStagingTarget } from "./helpers/staging";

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
    [process.env.VERCEL_TRUSTED_OIDC_TOKEN, "[REDACTED_OIDC_TOKEN]"],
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
  const target = getStagingTarget();
  await attachPreviewAccess(page, target);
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

  for (const module of modules) {
    const navigation = page.getByRole("navigation", { name: "Workspace navigation" });
    , "i");
    const link = navigation.getByRole("link", { name: labelSuffix });
    await expect(link).toHaveAttribute("href", module.path);
    await link.click();

    await expect.poll(() => new URL(page.url()).pathname).toBe(module.path);
    await expect(navigation).toBeVisible();
    await expect(page.getByRole("heading", { name: module.heading })).toBeVisible();
  }
});
