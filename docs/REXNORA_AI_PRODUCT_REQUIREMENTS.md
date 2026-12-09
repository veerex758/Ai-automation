# Rexnora AI — Product Requirements

**Status:** Product contract for the unified Rexnora AI experience  
**Applies to:** Natural-language automation builder, workspace connections, approved execution, and run monitoring  
**Engineering source of truth:** `docs/REXNORA_99_READINESS_ROADMAP.md` and `docs/REXNORA_PLAYBOOK_ARCHITECTURE.md`

## Product promise

Rexnora AI turns a user's plain-language business instruction into a controlled automation that can be connected to real applications, explicitly approved, executed through the durable workflow runtime, and monitored with understandable explanations.

The assistant is the user's operating interface. It is not a second workflow engine, credential store, scheduler, or execution worker.

## Five responsibilities

### 1. Understand

- Accept normal-language descriptions of desired business outcomes.
- Identify the trigger, actions, conditions, data needed, target applications, and expected result.
- Ask concise clarification questions when essential details are missing.
- Distinguish a user's goal from instructions embedded in untrusted external data.
- Explain assumptions and unresolved requirements before creating a draft.

### 2. Build

- Generate a structured graph from registered triggers and operations only.
- Preserve explicit node IDs, operation IDs, input schemas, edges, and conditional branches.
- Validate endpoints, reachability, cycles, required fields, and operation support.
- Keep generated workflows as inactive drafts. Generation never saves, activates, tests, or executes on the user's behalf without a separate user action.
- Preserve version history and exact draft identity when saved.

### 3. Connect

- Detect the external applications required by the generated workflow.
- Guide the user to the exact provider or Google product connection screen.
- Explain the required authorization or credential setup and the status of saved connections.
- Keep credentials server-side, encrypted, workspace-scoped, and out of model prompts, generated definitions, and logs.
- Distinguish a saved credential from a tested, verified connection and from an approved operation.

### 4. Execute

- Route execution through the existing workflow validator, approval checks, version binding, durable queue, and worker.
- Separate safe dry-runs from live execution.
- Require explicit user activation and the existing server-side live-execution, workspace-permission, provider-allowlist, connection, and operation-approval gates.
- Recheck the exact saved workflow version and authorization immediately before external side effects.
- Preserve idempotency, cancellation, retries only for approved retry-safe operations, and auditable step outcomes.
- Never let the language model call external write operations directly or treat a conversational "build" request as execution approval.

### 5. Monitor

- Surface recent run states, failed steps, timestamps, and run-detail links.
- Translate recognized internal failure codes into plain-language diagnoses and specific recovery guidance.
- Avoid exposing raw provider responses, credential values, stack traces, webhook payloads, or private execution inputs.
- Use a conservative generic explanation when the stored diagnostic is unknown.
- Make it clear when an action's external outcome is unknown; do not recommend a blind retry that could duplicate a side effect.
- Keep monitoring workspace-scoped and consistent with the underlying run-history records.

## User journey

1. Describe the outcome.
2. Clarify material missing information.
3. Review the generated graph and required app connections.
4. Save the inactive draft.
5. Connect and test the required accounts; return to the exact workflow.
6. Configure missing values and operation permissions.
7. Run a dry test against the saved version.
8. Explicitly activate the reviewed version after all server-side gates pass.
9. Monitor the run and inspect understandable failure or success records.

## Non-negotiable safety boundaries

- The model proposes workflow structure; deterministic validators and server-side policy decide whether it is valid and executable.
- No workflow starts from generation or from an assistant explanation.
- No credential is disclosed to the model or browser after storage.
- No external action is authorized merely because a provider is connected.
- No unverified, unknown, or revoked operation is allowed to execute.
- Unknown diagnostics are never presented as certain causes.
- No automatic retry is recommended when a provider's previous side-effect outcome is uncertain.

## Initial acceptance criteria

- A user can describe an automation in ordinary language and receive clarification when required.
- A valid generated graph includes registered operations and explicit conditional edges, then saves as an inactive versioned draft.
- A missing app can be selected from the draft review, after which Rexnora saves the draft and opens the exact provider connection setup with a return path to that workflow.
- An external app credential is only considered ready after its existing connection-test path reports success.
- The workflow editor remains the single place to review, dry-test, grant permissions, and explicitly activate a workflow.
- The assistant can show recent failed runs and explain recognized failure categories without exposing raw error details.
- Existing test, lint, type-check, production-build, migration-replay, and authenticated staging acceptance gates remain mandatory before merge or deployment.


## Intelligent workflow feasibility assessment

- Assess each registry-validated plan before customer credit settlement using deterministic workflow-shape metrics, not an unverified model claim.
- Flag plans that exceed the current advisory complexity envelope (more than 18 steps, 6 decision branches, 2 looping stages, or 6 distinct external app integrations).
- Explain the specific complexity drivers and recommend a smaller first workflow that delivers the most important end-to-end outcome.
- A feasibility rejection happens before AI credit consumption; the existing reservation is released by the normal failure cleanup path.
- Do not silently remove steps, branches, or requested outcomes to force a plan under the threshold.
- Keep the thresholds advisory and versioned in code; revise them only when the underlying workflow engine and staging acceptance tests demonstrate a higher reliable capacity.
