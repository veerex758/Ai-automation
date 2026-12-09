# Rexnora Playwright E2E

This repository uses one Playwright suite for browser-level staging acceptance. It extends the existing authenticated workflow-lifecycle test rather than replacing it.

## Suites

- `e2e/public-navigation.spec.ts`: homepage, accessible login modes, protected-dashboard redirect, and phone-width login layout.
- `e2e/unauthenticated-api.spec.ts`: application health plus authentication boundaries for workflow catalog, AI generation, workflow validation, and the internal scheduler.
- `e2e/workspace-journeys.spec.ts`: authenticated, read-only AI builder, Playbook setup, and navigation checks for Playbooks, AI agents, Integrations, Business requests, Decision inbox, and Billing.
- `e2e/workflow-lifecycle.spec.ts`: authenticated draft creation, definition save/reload, validation, dry-run, disabled activation, and cleanup.

The Playwright config runs the complete suite in Desktop Chrome and runs the public navigation suite a second time using the Pixel 7 mobile viewport. The authenticated data-mutation test is desktop-only.

## Staging-only guard

Set `AIVANTA_E2E_BASE_URL` to the canonical HTTPS branch-preview alias for:

`integration/saas-core-stage3-realestate-20261123`

The new public and API suites reject known production aliases, non-HTTPS URLs, and hostnames that do not clearly identify a staging/preview target. Do not point the suite at a production domain.

For a Vercel-protected Preview deployment, the runner also needs a short-lived `VERCEL_TRUSTED_OIDC_TOKEN`. The token is attached only to requests for the exact validated preview origin. Do not save this token in the repository or paste it into chat.

## GitHub Actions

The authenticated staging Playwright workflow runs automatically whenever the agent pushes an update to the dedicated E2E branch:

`feature/rexnora-playwright-e2e-20261209`

Workflow: `.github/workflows/workflow-lifecycle-e2e.yml`. It targets the canonical staging deployment only. There is no manual dispatch requirement.

Required GitHub environment configuration:

- Variable: `AIVANTA_E2E_BASE_URL`
- Secrets: `AIVANTA_E2E_EMAIL`, `AIVANTA_E2E_PASSWORD`
- GitHub OIDC: already requested by the workflow using `id-token: write`

The workflow uses Node.js 22, installs Chromium, obtains a short-lived GitHub Actions OIDC token, verifies Vercel Trusted Sources accepts it, and then runs `npm run test:e2e`. On failure it sanitizes `test-results/` before uploading diagnostics for seven days.

Vercel project setup (one-time): Settings → Deployment Protection → Trusted Sources → External Services → Add → GitHub Actions. Select GitHub account `veerex758`, repository `Ai-automation`, branch `feature/rexnora-playwright-e2e-20261209`, and allow the Preview environment. Leave the workflow-name filter blank unless its exact OIDC `workflow` claim has been verified. Keep Vercel Authentication enabled; do not create a public exception or disable protection.

## Local execution

Install the project's dependencies and browser once, then run:

```bash
npx playwright install chromium
npm run test:e2e
```

Authenticated lifecycle coverage additionally requires the staging URL and dedicated staging test-account credentials. A protected preview also requires the short-lived Vercel OIDC token. Never use production credentials.

## Side-effect boundaries

- The public navigation and API suites do not sign in, create records, connect integrations, call AI providers, or send messages. The authenticated workspace journey suite signs into the dedicated test account but only reads module pages and fills an unsent prompt; it does not call AI providers or save drafts.
- The authenticated lifecycle test creates a uniquely named draft in the dedicated E2E workspace, exercises a dry-run, verifies activation remains blocked, and deletes the draft.
- No test enables live execution or uses real provider side effects.
- Traces remain disabled globally. The authenticated spec captures its trace only after login and preserves the existing sanitization step before artifact upload.
- Failed screenshots and sanitized diagnostics are stored under `test-results/`.
