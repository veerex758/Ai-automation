/* global module */
const FAILURE_GUIDANCE = [
  {
    matches: [/CONNECTION_REQUIRED$/, /CONNECTION_NOT_VERIFIED$/, /CONNECTION_NOT_READY$/, /REAUTH_REQUIRED$/, /CREDENTIALS_DECRYPT_FAILED$/, /CONNECTION_SELECTION_REQUIRED$/],
    title: "An application connection needs attention",
    summary: "Rexnora could not use the account selected for this step. The account may be disconnected, require reauthorization, or need to be selected again.",
    recommendedAction: "Open Connections, choose the account required by this step, complete authorization if prompted, and run a dry test before activating the workflow.",
  },
  {
    matches: [/OPERATION_NOT_APPROVED$/, /APPROVAL_REQUIRED$/, /WORKSPACE_PERMISSION_REQUIRED$/],
    title: "A required workspace permission is missing",
    summary: "The workflow reached an action that has not been approved for this workspace or user.",
    recommendedAction: "Ask a workspace owner or administrator to review and approve the exact integration operation, then test the workflow again.",
  },
  {
    matches: [/AI_NOT_CONFIGURED$/, /AI_PROVIDER_SETTINGS_UNAVAILABLE$/, /AI_PROVIDER_AUTH_ERROR$/, /API_KEY_INVALID$/, /PROVIDER_CREDENTIALS_INVALID$/],
    title: "The AI provider is not configured correctly",
    summary: "Rexnora could not authenticate with the configured AI provider. The workflow was stopped instead of continuing with an unverified provider.",
    recommendedAction: "Open Connections, verify the Gemini connection and API key, test the connection, and retry the workflow after the check passes.",
  },
  {
    matches: [/RATE_LIMITED$/, /PROVIDER_BUSY$/, /PROVIDER_TIMEOUT$/, /AI_PROVIDER_TIMEOUT$/, /REQUEST_TIMEOUT$/],
    title: "The provider is temporarily unavailable",
    summary: "The connected service is busy, rate-limited, or did not respond before Rexnora's timeout. A timeout does not prove that an external provider completed an action.",
    recommendedAction: "Check the provider status and run history. Retry only after confirming the previous attempt did not complete an external side effect.",
  },
  {
    matches: [/INVALID_REGISTRY_WORKFLOW_DEFINITION$/, /WORKFLOW_VALIDATION_FAILED$/, /REGISTRY_OPERATION_NOT_FOUND$/, /UNKNOWN_WORKFLOW_OPERATION$/, /WORKFLOW_STEP_FAILED$/, /SCHEMA_VALIDATION_FAILED$/],
    title: "A workflow step failed validation or execution",
    summary: "A saved step could not be validated or completed with its registered operation. Rexnora stopped the run rather than guessing how to continue.",
    recommendedAction: "Open the workflow editor, inspect the failed step's required fields and operation, save the corrected version, then run a dry test.",
  },
  {
    matches: [/WEBHOOK_SIGNATURE_INVALID$/, /WEBHOOK_TIMESTAMP_INVALID$/, /WEBHOOK_REPLAY_DETECTED$/, /WEBHOOK_SECRET_REQUIRED$/],
    title: "The incoming webhook could not be verified",
    summary: "Rexnora rejected the incoming event because its signature, timestamp, replay protection, or signing secret did not pass verification.",
    recommendedAction: "Check the sending service's webhook URL and signing-secret configuration. Send a fresh signed test event; do not disable signature verification.",
  },
  {
    matches: [/EXECUTION_CANCELLED$/, /WORKFLOW_CANCELLED$/],
    title: "The workflow run was cancelled",
    summary: "The run was stopped by a cancellation request. This is not necessarily a provider failure.",
    recommendedAction: "Review the run history and start a new run only when the workflow is ready.",
  },
];

function extractFailureCode(value) {
  if (typeof value !== "string") return null;
  const matches = value.match(/[A-Z][A-Z0-9_]{2,79}/g) || [];
  for (const candidate of matches) {
    if (FAILURE_GUIDANCE.some((entry) => entry.matches.some((pattern) => pattern.test(candidate)))) {
      return candidate;
    }
  }
  return null;
}

function explainWorkflowFailure(...values) {
  for (const value of values.flat()) {
    const code = extractFailureCode(value);
    if (!code) continue;
    const guidance = FAILURE_GUIDANCE.find((entry) => entry.matches.some((pattern) => pattern.test(code)));
    if (guidance) {
      return {
        title: guidance.title,
        summary: guidance.summary,
        recommendedAction: guidance.recommendedAction,
      };
    }
  }
  return {
    title: "Rexnora could not complete this run",
    summary: "The run contains a failed step, but its recorded diagnostic does not match a known failure category. Rexnora is withholding raw provider output and internal error details.",
    recommendedAction: "Open the run details, inspect the failed step, and check its connection, required inputs, and workspace approval before retrying.",
  };
}

module.exports = { explainWorkflowFailure, extractFailureCode };
