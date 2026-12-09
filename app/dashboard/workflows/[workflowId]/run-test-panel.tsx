"use client";

import { useRef, useState } from "react";
import SafeMockTestPanel from "./safe-mock-test-panel";

type LiveRunResult = {
  jobId: string;
  runId: string;
  status: string;
  attempts: number;
  errorCode?: string;
  checkpoints: Array<{ step_id: string; step_position: number; status: string }>;
};

type WorkflowDefinition = {
  nodes: Array<{
    id: string;
    type: "trigger" | "action" | "condition";
    title?: string;
    settings?: Record<string, string | undefined>;
    registryNodeId?: string;
    registryOperationId?: string;
    registryInput?: Record<string, unknown>;
  }>;
  edges?: Array<{ id: string; source: string; target: string; label: "true" | "false" | "next" }>;
};
type CatalogOperation = {
  id: string;
  name: string;
  description?: string;
  inputSchema?: {
    properties?: Record<string, { type?: string; title?: string; description?: string; enum?: unknown[] }>;
    required?: string[];
  };
};
type CatalogNode = {
  id: string;
  name: string;
  auth?: { type: "none" | "oauth2" | "apiKey" | "connectionString" };
  triggers: CatalogOperation[];
  actions: CatalogOperation[];
};

export default function RunTestPanel({
  workflowId,
  hasUnsavedChanges,
  workflowStatus,
  isWebhookTrigger = false,
  definition,
  registryCatalog,
}: {
  workflowId: string;
  hasUnsavedChanges: boolean;
  workflowStatus: string;
  isWebhookTrigger?: boolean;
  definition: WorkflowDefinition;
  registryCatalog: CatalogNode[];
}) {
  const [liveInput, setLiveInput] = useState(JSON.stringify({
    name: "Real lead",
    email: "lead@example.com",
    status: "new",
  }, null, 2));
  const [sendingLive, setSendingLive] = useState(false);
  const [liveError, setLiveError] = useState("");
  const [liveNotice, setLiveNotice] = useState("");
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [liveResult, setLiveResult] = useState<LiveRunResult | null>(null);
  const idempotencyKey = useRef<string | null>(null);

  async function runLive() {
    if (sendingLive || hasUnsavedChanges || workflowStatus !== "active" || isWebhookTrigger) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(liveInput);
    } catch {
      setLiveError("Live input must be valid JSON.");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setLiveError("Live input must be a JSON object.");
      return;
    }

    const confirmed = window.confirm(
      "Queue a REAL workflow run? It may perform the external actions configured in this graph. This cannot be undone.",
    );
    if (!confirmed) return;

    if (!idempotencyKey.current) idempotencyKey.current = crypto.randomUUID();
    setSendingLive(true);
    setLiveError("");
    setLiveNotice("");
    setLiveResult(null);
    setActiveJobId(null);
    try {
      const response = await fetch("/api/workflows/" + workflowId + "/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey.current },
        body: JSON.stringify({ mode: "live", input: parsed }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not queue this live workflow.");
      const jobId = data.jobId as string;
      const runId = data.runId as string;
      setActiveJobId(jobId);
      let finalJob: { status: string; attempts: number; last_error_code?: string | null } | null = null;
      let checkpoints: LiveRunResult["checkpoints"] = [];
      for (let attempt = 0; attempt < 60; attempt++) {
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        const statusResponse = await fetch(`/api/workflows/${workflowId}/executions/${jobId}`, { cache: "no-store" });
        const statusData = await statusResponse.json();
        if (!statusResponse.ok) throw new Error(statusData.error || "Could not read execution status.");
        finalJob = statusData.job;
        checkpoints = Array.isArray(statusData.checkpoints) ? statusData.checkpoints : [];
        if (finalJob && ["succeeded", "dead_letter", "cancelled"].includes(finalJob.status)) break;
      }
      if (!finalJob || !["succeeded", "dead_letter", "cancelled"].includes(finalJob.status)) {
        throw new Error("The workflow is still queued or running. Its job is saved; check run history before trying again.");
      }
      idempotencyKey.current = null;
      setActiveJobId(null);
      setLiveResult({
        jobId,
        runId,
        status: finalJob.status,
        attempts: finalJob.attempts,
        errorCode: finalJob.last_error_code ?? undefined,
        checkpoints,
      });
    } catch (cause) {
      setLiveError(cause instanceof Error ? cause.message : "Could not execute this live run.");
      // Retain the idempotency key after network failure to prevent duplicate provider effects.
    } finally {
      setSendingLive(false);
    }
  }

  async function cancelLive() {
    if (!activeJobId || cancelling) return;
    setCancelling(true);
    setLiveError("");
    setLiveNotice("");
    try {
      const response = await fetch("/api/workflows/" + workflowId + "/executions/" + activeJobId, { method: "PATCH" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not cancel this execution.");
      setLiveNotice(data.message || "Cancellation requested.");
    } catch (cause) {
      setLiveError(cause instanceof Error ? cause.message : "Could not cancel this execution.");
    } finally {
      setCancelling(false);
    }
  }

  return (
    <>
      <SafeMockTestPanel
        workflowId={workflowId}
        hasUnsavedChanges={hasUnsavedChanges}
        definition={definition}
        registryCatalog={registryCatalog}
      />
      <section className="live-integration-card" aria-labelledby="live-execution-title">
        <div className="live-integration-top">
          <strong id="live-execution-title">Live execution</strong>
          <span className={workflowStatus === "active" && !hasUnsavedChanges && !isWebhookTrigger ? "integration-ready" : "integration-pending"}>
            {workflowStatus === "active" && !hasUnsavedChanges && !isWebhookTrigger ? "ACTIVE" : "SETUP REQUIRED"}
          </span>
        </div>
        <p>
          {isWebhookTrigger
            ? "This workflow is webhook-triggered. Live runs start only from a correctly signed inbound event."
            : workflowStatus !== "active"
              ? "Activate this saved workflow only after its exact version passes a mock test and all workspace connections and operation approvals are verified."
              : hasUnsavedChanges
                ? "Save your workflow changes before live execution."
                : "This is a real execution path. The server rechecks provider policies, workspace credentials, and operation approvals before each external action."}
        </p>
        {!isWebhookTrigger && <>
          <label htmlFor="live-run-input">Live input · JSON object</label>
          <textarea id="live-run-input" rows={4} spellCheck={false} value={liveInput} onChange={(event) => setLiveInput(event.target.value)} />
          <button className="builder-run live-run-button" type="button" onClick={() => void runLive()} disabled={sendingLive || hasUnsavedChanges || workflowStatus !== "active"}>
            {sendingLive ? "Running workflow…" : "▶ Run live workflow"}
          </button>
          {activeJobId && <button className="builder-run live-run-button" type="button" onClick={() => void cancelLive()} disabled={cancelling}>
            {cancelling ? "Requesting cancellation…" : "Cancel execution"}
          </button>}
        </>}
        {liveNotice && <p className="dry-run-hint" role="status">{liveNotice}</p>}
        {liveError && <p className="dry-run-error" role="alert">{liveError}</p>}
        {liveResult && <div className="live-run-success" role="status">
          <strong>Durable execution {liveResult.status}</strong>
          <span>Run {liveResult.runId.slice(0, 8)} · {liveResult.attempts} attempt(s) · {liveResult.checkpoints.length} checkpoints</span>
          <p>{liveResult.status === "succeeded"
            ? "The workflow completed. Its actual step results are saved in run history."
            : liveResult.status === "cancelled"
              ? "The execution was cancelled. Completed checkpoints remain in run history."
              : "The workflow exhausted its approved retry policy and was moved to dead-letter. " +
                (liveResult.errorCode ? "Error: " + liveResult.errorCode + ". " : "") +
                "Check run history and reconcile any provider outcome before starting a new live run."}</p>
        </div>}
      </section>
    </>
  );
}
