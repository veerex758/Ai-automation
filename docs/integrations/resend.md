# Resend email integration

Resend is the first outbound notification integration for the Rexnora real-estate Playbook. The initial live use is an **agency notification** after an enquiry has been qualified and the applicable deterministic rules and action permissions allow the notification.

This guide describes the current workspace-connection path. Older environment-variable-based Resend setup instructions are legacy compatibility guidance and must not be used as the normal way to connect a new workspace.

## Workspace connection setup

1. Sign in to the intended Rexnora workspace as an owner or administrator.
2. Open the workspace's **Connections** area and add a Resend connection.
3. Enter the Resend API credential through the connection form. Do not paste credentials into workflow descriptions, prompts, support tickets, GitHub issues or source files.
4. Use a sender address/domain that Resend has verified for the account.
5. Run the provider's explicit connection/test action. A successful credential save alone is not a passed test.
6. Configure and approve the agency notification recipient through the Playbook's workspace recipient controls. The notification recipient is not taken from lead-supplied data.
7. Select the exact Resend connection ID in the Playbook/workflow. Do not rely on an implicit default account.

Only an owner or administrator may create, test, rotate or disconnect workspace connections. Credentials are stored in the encrypted workspace secret store. Current v2 writes use AES-256-GCM with associated data bound to the workspace, provider and connection ID. The browser and saved workflow definition receive safe connection metadata and IDs, not the API key. The worker resolves and decrypts the exact connection server-side immediately before the operation.

Adding a second Resend account must not change the account selected by an existing Playbook. Rotating or reconnecting a connection invalidates its prior test state until it is tested again.

## First-pilot notification flow

The target flow is:

`Approved enquiry intake → Gemini qualification → deterministic Playbook rules → approved agency recipient → Resend`

The notification should contain only the approved lead summary and the necessary qualification fields. Gemini output does not authorize the send. The action still requires:

- the exact saved and freshly tested Resend workspace connection;
- an approved Resend operation for the workspace;
- the required server-side live/provider gates;
- an owner/admin-approved agency recipient;
- the exact active Playbook/workflow version and a durable, idempotent dispatch.

Consent-based follow-up to a lead is a separate path. It must use the consent-aware follow-up queue and pass the database-owned authorization gate immediately before dispatch. Do not send lead follow-ups merely because an agency notification succeeded.

## Safe testing and live enablement

- Prefer the non-destructive connection verification endpoint where supported.
- A test email is an external side effect. It is sent only after an explicit test action and only to the configured test recipient.
- Safe Preview / mock workflow testing must not call Resend or another provider.
- Do not enable staging live execution until authenticated owner/admin acceptance, real Gemini and Resend connection tests, recipient approval, duplicate/retry tests and the synthetic lead-to-notification path pass.
- The global live gate and per-provider live allowlist remain disabled by default in a fresh environment. Enabling one provider must not enable every catalog operation.
- Production credentials, recipient allowlists and execution gates are outside the scope of this staging acceptance.

## Idempotency and retry behavior

The durable worker sends a stable per-job/per-step idempotency key to Resend. This is required to prevent a repeated attempt from sending the same email twice when the worker loses its lease or the provider response is uncertain.

Automatic live retry is limited to workflows whose actions all belong to the explicit retry-safe allowlist and that contain the Resend email operation. Such workflows are capped at three attempts and at a 20-hour retry window. Other live workflows remain single-attempt when provider acceptance is uncertain. A timeout does not prove that an email was rejected.

Check the saved run and delivery activity before attempting a new dispatch. Never bypass idempotency by generating a new key simply because the first request timed out.

## Status reporting

A successful Resend API response means the provider accepted the request. It is not proof that the recipient's mail server delivered the message or that the recipient read it. The Playbook/Outcome Ledger must report the status actually recorded by the provider and application; missing delivery evidence must remain unknown rather than being shown as delivered.

## Troubleshooting

| Symptom | Check |
|---|---|
| Connection missing | Confirm the correct workspace and exact Resend connection ID are selected. |
| Connection is not ready | Confirm the connection is still connected and its latest provider test passed. Re-test after credential rotation. |
| Sender rejected | Verify the sender/domain in Resend and use that exact verified sender identity. |
| Recipient blocked | Ask a workspace owner/admin to confirm the agency recipient is approved for the Playbook. Never bypass the allowlist. |
| Provider timeout or uncertain result | Check the persisted run and Resend delivery state before retrying. Reuse the same logical dispatch/idempotency key. |
| No email during Safe Preview | This is expected. Preview is side-effect-free and must not call Resend. |
| Lead follow-up is paused | Check current contact consent, contact preference, agent takeover/customer response state and the follow-up lease. |

## Legacy compatibility note

The repository retains legacy server-side `AIVANTA_*` live-execution flag names and a restricted legacy workflow path for backward compatibility. Those names are not the current product name and must not be copied into new UI labels or used as a substitute for workspace connection setup. The legacy live path is restricted to a manual trigger and a single Resend email action. New Playbooks should use the canonical registry-backed definition and workspace-owned connection model.

Never expose an API key in a `NEXT_PUBLIC_*` variable, commit it to Git, or log its value.
