import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  timeout: 90_000,
  // Credentials must never enter Playwright's automatic trace or screenshot.
  // The E2E spec captures masked screenshots and starts tracing only after login.
  use: {
    baseURL: process.env.AIVANTA_E2E_BASE_URL || "http://127.0.0.1:3000",
    trace: "off",
    screenshot: "off",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
