import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  timeout: 90_000,
  outputDir: "test-results",
  // Credentials must never enter Playwright's automatic trace or screenshot.
  // The authenticated lifecycle spec captures masked screenshots and starts tracing
  // only after login, then relies on the repository sanitizer before artifact upload.
  use: {
    baseURL: process.env.AIVANTA_E2E_BASE_URL || "http://127.0.0.1:3000",
    trace: "off",
    screenshot: "off",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Run the public navigation suite at a phone viewport as a separate project.
      // The authenticated workflow mutation test remains desktop-only.
      name: "mobile-chromium",
      testMatch: "**/public-navigation.spec.ts",
      use: { ...devices["Pixel 7"] },
    },
  ],
});
