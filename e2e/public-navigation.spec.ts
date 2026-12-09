import { expect, test } from "@playwright/test";
import { attachPreviewAccess, getStagingTarget } from "./helpers/staging";

test.skip(
  !process.env.AIVANTA_E2E_BASE_URL,
  "Set AIVANTA_E2E_BASE_URL to the canonical staging/preview deployment.",
);

// This suite does not enter credentials or create application data, so failure
// screenshots are safe to retain. Authenticated tests keep their stricter policy.
test.use({ screenshot: "only-on-failure" });

test.beforeEach(async ({ page }) => {
  const target = getStagingTarget();
  await attachPreviewAccess(page, target);
});

test("public homepage renders Rexnora positioning and workspace entry point", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /intelligence in motion/i })).toBeVisible();

  const getStarted = page.getByRole("link", { name: /get started/i }).first();
  await expect(getStarted).toHaveAttribute("href", "/dashboard");
});

test("login form exposes accessible sign-in and account-creation modes", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();

  const email = page.getByLabel("Email address");
  const password = page.getByLabel("Password");
  await expect(email).toHaveAttribute("type", "email");
  await expect(password).toHaveAttribute("type", "password");

  await page.getByRole("tab", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await expect(page.getByLabel("Full name")).toBeVisible();

  await page.getByRole("tab", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await expect(page.getByRole("button", { name: /sign in to workspace/i })).toBeVisible();
});

test("unauthenticated visitors are redirected away from the workspace", async ({ page }) => {
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/login(?:[/?#]|$)/);
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
});

test("login layout fits a phone viewport without horizontal page overflow", async ({ page }) => {
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();

  const dimensions = await page.evaluate(() => ({
    documentWidth: Math.max(
      document.documentElement.scrollWidth,
      document.body.scrollWidth,
    ),
    viewportWidth: document.documentElement.clientWidth,
  }));

  expect(
    dimensions.documentWidth,
    `Login page overflows horizontally: document=${dimensions.documentWidth}px, viewport=${dimensions.viewportWidth}px`,
  ).toBeLessThanOrEqual(dimensions.viewportWidth + 1);
});
