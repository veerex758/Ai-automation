# Rexnora Playwright E2E

This repository uses one Playwright suite for browser-level staging acceptance. It extends the existing authenticated workflow-lifecycle test rather than replacing it.

## Suites

- `e2e/public-navigation.spec.ts`: homepage, accessible login modes, protected-dashboard redirect, and phone-width login layout.
- `e2e/unauthenticated-api.spec.ts`: application health plus authentication boundaries for workflow catalog, AI generation, workflow validation, and the internal scheduler.
- `e2e/workspace-journeys.spec.ts`: authenticated AI Builder and Playbook setup, core workspace navigation, and a mocked Home Services inbox check proving a saved draft can be selected for safe testing while live dispatch remains disabled.
- `e2e/workflow-lifecycle.spec.ts`: authenticated draft creation, definition save/reload, validation, dry-run, disabled activation, and cleanup.

The Playwright config runs the complete suite in Desktop Chrome and runs the public navigation suite a second time using the Pixel 7 mobile viewport. The authenticated data-mutation test is desktop-only.

## Staging-only guard

Set `AIVANTA_E2E_BASE_URL` to the canonical HTTPS branch-preview alias for:

`integration/saas-core-stage3-realestate-20261123`

The public and API suites reject known production aliases, non-HTTPS URLs, and hostnames that do not clearly identify a staging/preview target. The authenticated lifecycle test independently enforces the same staging-origin guard. Do not point the suite at a production domain.

## Preview access and application authentication

Vercel Deployment Protection (SSO, password protection, and trusted-IP protection) is disabled for this project so the automated browser runner can reach Preview deployments without an identity-bypass token. Anyone who obtains a Preview URL can therefore reach the deployed public surface. This does not grant access to a Rexnora workspace: dashboard routes and protected APIs must continue to enforce application authentication.

Do not place production data, production credentials, or real customer information in staging. Use only the dedicated staging E2E account and staging data. Do not add an authentication bypass to the application or send Vercel access headers from the test suite.

## GitHub Actions

The authenticated staging Playwright suite runs automatically on every push to the canonical staging branch:

`integration/saas-core-stage3-realestate-20261123`

Workflow: `.github/workflows/workflow-lifecycle-e2e.yml`. It is deliberately not tied to the temporary E2E feature branch and does not require a manual dispatch. When a change is merged or pushed to staging, GitHub Actions waits for the Vercel Preview status to succeed for that exact commit before opening the configured staging URL. A newer push cancels the older in-progress run so a moving branch alias cannot silently make an old run test a newer deployment.

Required GitHub `staging` environment configuration:

- Variable: `AIVANTA_E2E_BASE_URL`
- Secrets: `AIVANTA_E2E_EMAIL`, `AIVANTA_E2E_PASSWORD`

The workflow fails before browser execution if any required URL or credential is missing, or if the target is not HTTPS staging/preview. It uses Node.js 22, installs Chromium, and runs `npm run test:e2e`. The job is allowed up to 40 minutes. On failure it sanitizes `test-results/` before uploading diagnostics for seven days.

## Local execution

Install the project's dependencies and browser once, then run:

```bash
npx playwright install chromium
npm run test:e2e
```

Authenticated lifecycle coverage requires the staging URL and dedicated staging test-account credentials. Never use production credentials.

## Side-effect boundaries

- The public navigation and API suites do not sign in, create records, connect integrations, call AI providers, or send messages. The authenticated workspace journey suite signs into the dedicated test account but only reads module pages and fills an unsent prompt; it does not call AI providers or save drafts.
- The authenticated lifecycle test creates a uniquely named draft in the dedicated E2E workspace, exercises a dry-run, verifies activation remains blocked, and deletes the draft.
- No test enables live execution or uses real provider side effects.
- Traces remain disabled globally. The authenticated spec captures its trace only after login and preserves the existing sanitization step before artifact upload.
- Failed screenshots and sanitized diagnostics are stored under `test-results/`.
