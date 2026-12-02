# Rexnora

Rexnora is an outcome-first automation platform. Teams describe a business result, build a controlled **Playbook**, inspect and safely test it, then explicitly activate the exact approved version.

The product is designed around control and operational proof: AI proposes a draft; registered operations, deterministic rules and human approvals govern what may run; a durable worker executes approved versions; workspace users can inspect the resulting activity and delivery state.

## First commercial pilot

The first target use case is **Qualify property enquiries**:

`Approved intake → Gemini qualification → deterministic rules → human review when required → approved Resend agency notification → persisted outcome`

Generated workflows remain drafts. Generation, schema repair and Safe Preview do not activate a workflow or send external messages.

The first live integration path is deliberately narrow: Gemini for qualification/generation and Resend for an owner/admin-approved agency notification. WhatsApp delivery, Google Calendar bookings, live CRM writes and broad autonomous agents are not part of first-pilot acceptance.

The wider real-estate product roadmap retains four Playbook templates: speed-to-lead and qualification, property inspection and calendar booking, long-term buyer/investor nurture, and back-office automation. These are staged capabilities; each provider and live action must pass its own connection, permission, safety and customer-acceptance gates before it is marketed as live-ready.

## Product and engineering documentation

- [First-pilot product requirements](docs/REXNORA_PRODUCT_REQUIREMENTS.md)
- [99-point readiness roadmap](docs/REXNORA_99_READINESS_ROADMAP.md)
- [Playbook architecture](docs/REXNORA_PLAYBOOK_ARCHITECTURE.md)
- [Durable execution queue](docs/execution/durable-queue.md)
- [Stage 3 staging acceptance record](docs/REXNORA_STAGE3_STAGING_ACCEPTANCE.md)
- [Resend integration guide](docs/integrations/resend.md)

## Verified staging baseline

The canonical staging branch is:

`integration/saas-core-stage3-realestate-20261123`

The last recorded application baseline is `da6e3c857f2c8f13834a136b72b7e81fe7d7c595`. At that exact commit, CI, clean migration replay and database-service integration checks passed, and Vercel reported the matching Preview deployment as READY:

- [Staging Preview](https://ai-automation-dfszhv81o-veerex-org.vercel.app)
- [Vercel deployment](https://vercel.com/veerex-org/ai-automation/51REKZVjWceYWqfj8rkNgpEbYHTS)

This is automated and deployment evidence, not authenticated end-to-end acceptance or approval for Production. Real workspace Gemini/Resend acceptance, a complete synthetic-lead run and pilot-agency sign-off remain release gates. Production deployment and customer traffic are not authorized by a green CI run or READY Preview.

## Stack

- Next.js App Router
- React and TypeScript
- Supabase PostgreSQL, Auth and Row Level Security
- Server-side encrypted workspace integration credentials
- Durable PostgreSQL-backed workflow queue and Vercel-hosted workers

## Local development

Requirements: Node.js 20.9+ and npm.

```bash
npm install
npm run dev
```

Open `http://localhost:3000` in your browser.

## Engineering principles

- One canonical, versioned workflow definition; the Playbook is the primary experience and the graph is its execution view.
- Generation is review-only. Activation and live execution are explicit actions.
- Every external action is bound to a workspace, exact connection, operation approval and applicable recipient/consent policy.
- Idempotency, lease ownership, checkpoints, bounded retries and dead-letter handling protect execution.
- Failed or invalid generation does not consume a Rexnora AI credit.
- Never commit credentials. Secrets must remain server-side and encrypted; do not expose them through `NEXT_PUBLIC_*` variables.
- A catalog entry is not proof of a tested or customer-accepted integration.
