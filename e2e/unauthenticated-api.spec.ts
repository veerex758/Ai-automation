import { expect, test } from "@playwright/test";
import { getStagingTarget, previewAccessHeaders } from "./helpers/staging";

test.skip(
  !process.env.AIVANTA_E2E_BASE_URL,
  "Set AIVANTA_E2E_BASE_URL to the canonical staging/preview deployment.",
);

function endpoint(path: string): string {
  return new URL(path, getStagingTarget()).toString();
}

const headers = previewAccessHeaders();

test("health endpoint reports a healthy application", async ({ request }) => {
  const response = await request.get(endpoint("/api/health"), { headers });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/json");
  expect((await response.json()).status).toBe("ok");
});

test("workflow action catalogue rejects unauthenticated access", async ({ request }) => {
  const response = await request.get(endpoint("/api/workflows/actions"), { headers });
  expect(response.status()).toBe(401);
  expect((await response.json()).error).toBe("Authentication required.");
});

test("AI workflow generation rejects unauthenticated access before processing", async ({ request }) => {
  const response = await request.post(endpoint("/api/ai/generate-workflow"), {
    data: {},
    headers,
  });
  expect(response.status()).toBe(401);
  expect((await response.json()).error).toBe("Authentication required.");
});

test("workflow validation rejects unauthenticated access", async ({ request }) => {
  const response = await request.post(endpoint("/api/workflows/validate"), {
    data: {},
    headers,
  });
  expect(response.status()).toBe(401);
  expect((await response.json()).error).toBe("Authentication required.");
});

test("internal scheduler does not process unauthenticated requests", async ({ request }) => {
  const response = await request.post(endpoint("/api/internal/scheduler"), { headers });
  const body = await response.json() as Record<string, unknown>;

  // Staging deliberately disables scheduler execution. That route returns a
  // harmless disabled response before checking credentials; assert that it
  // performed no work. If enabled, unauthenticated requests must be rejected.
  if (response.status() === 200) {
    expect(body).toMatchObject({ disabled: true, claimed: 0, queued: 0, failed: 0 });
    return;
  }

  expect([401, 503]).toContain(response.status());
  expect(typeof body.error).toBe("string");
});
