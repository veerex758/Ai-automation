"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import mockTest from "@/lib/workflows/mock-test.cjs";

type WorkflowNode = {
  id: string;
  type: "trigger" | "action" | "condition";
  title?: string;
  settings?: Record<string, string | undefined>;
  registryNodeId?: string;
  registryOperationId?: string;
  registryInput?: Record<string, unknown>;
};
type WorkflowDefinition = {
  nodes: WorkflowNode[];
  edges?: Array<{ id: string; source: string; target: string; label: "true" | "false" | "next" }>;
};
type CatalogOperation = {
  id: string;
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { type?: string; title?: string; description?: string; enum?: unknown[] }>; required?: string[] };
};
type CatalogNode = {
  id: string;
  name: string;
  auth?: { type: "none" | "oauth2" | "apiKey" | "connectionString" };
  triggers: CatalogOperation[];
  actions: CatalogOperation[];
};
type RunStep = {
  stepId: string;
  position: number;
  type: "trigger" | "action" | "condition";
  title: string;
  status: "simulated" | "skipped" | "failed";
  message: string;
  conditionMatched?: boolean;
};
type RunResult = {
  mode: "dry_run";
  status: "succeeded" | "failed";
  sideEffectsPerformed: false;
  steps: RunStep[];
};
type RunHistoryItem = {
  id: string;
  mode: string;
  workflow_version: number;
  status: string;
  created_at: string;
  duration_ms: number;
  steps: Array<{ id: string; status: string; title: string; position: number }>;
};
type Integration = {
  id: string;
  provider: string;
  display_name?: string;
  status?: string;
  last_test_status?: string | null;
  updated_at?: string;
};
type GoogleConnection = {
  id: string;
  product: "gmail" | "sheets" | "drive" | "calendar" | "docs" | "forms" | "youtube" | "contacts";
  account_email: string;
  status?: string;
  last_test_status?: string | null;
  created_at?: string;
};
type IntegrationCheck = {
  provider: string;
  label: string;
  status: "connected" | "missing" | "failed" | "unsupported";
  message: string;
};
type PreflightIssue = { nodeId: string; field: string; message: string };

const { createMockLeadInput, validateWorkflowForMockTest, buildEmailDraftPreviews } = mockTest;

const READ_ONLY_TEST_PROVIDERS = new Set([
  "resend", "openai", "gemini", "slack", "notion", "hubspot", "twilio", "shopify", "stripe", "linear",
  "cloudflare", "groq", "mistral", "discord", "telegram", "whatsapp_business", "sendgrid", "mailgun", "postmark",
  "github", "gitlab", "sentry", "vercel", "calendly", "zendesk", "freshdesk", "serpapi", "openweather", "elevenlabs",
  "stability_ai", "hugging_face", "pinecone", "microsoft_teams", "salesforce", "pipedrive", "zoho_crm", "freshsales",
  "close", "apollo", "intercom", "jira", "asana", "trello", "clickup", "monday", "todoist", "airtable", "bitbucket",
  "netlify", "woocommerce", "paypal", "paddle", "square", "razorpay", "zoom", "cal_com", "supabase", "postgresql",
  "mysql", "mongodb", "redis", "firebase", "dropbox", "aws_s3", "cloudflare_r2",
]);
const PROVIDER_ALIASES: Record<string, string> = {
  email: "resend",
  "http-request": "http",
  http_request: "http",
};
const GOOGLE_PRODUCT_BY_NODE: Record<string, GoogleConnection["product"]> = {
  gmail: "gmail",
  google_sheets: "sheets",
};
function integrationProviderForNode(node: WorkflowNode, catalog: CatalogNode[]): string | null {
  const nodeId = node.registryNodeId ?? node.settings?.provider ?? "";
  const registered = catalog.find((item) => item.id === nodeId);
  // The executable registry is the source of truth: internal/no-auth nodes do
  // not need a workspace integration, while credential-backed nodes do.
  if (registered?.auth?.type === "none") return null;
  if (!registered) return null;
  return PROVIDER_ALIASES[nodeId] ?? nodeId;
}

function integrationLabel(provider: string): string {
  return provider.replace(/_/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

export default function SafeMockTestPanel({
  workflowId,
  hasUnsavedChanges,
  definition,
  registryCatalog,
}: {
  workflowId: string;
  hasUnsavedChanges: boolean;
  definition: WorkflowDefinition;
  registryCatalog: CatalogNode[];
}) {
  const [input, setInput] = useState(() => JSON.stringify(createMockLeadInput(definition), null, 2));
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<RunResult | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [history, setHistory] = useState<RunHistoryItem[]>([]);
  const [issues, setIssues] = useState<PreflightIssue[]>([]);
  const [integrationChecks, setIntegrationChecks] = useState<IntegrationCheck[]>([]);
  const [integrationCheckError, setIntegrationCheckError] = useState("");
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [mockGenerated, setMockGenerated] = useState(false);

  const parsedMock = useMemo(() => {
    try {
      const value = JSON.parse(input);
      return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }, [input]);

  const emailPreviews = useMemo(
    () => parsedMock ? buildEmailDraftPreviews(definition, parsedMock) : [],
    [definition, parsedMock],
  );

  const loadHistory = useCallback(async () => {
    try {
      const response = await fetch("/api/workflows/" + workflowId + "/runs", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      setHistory(Array.isArray(data.runs) ? data.runs : []);
    } catch {
      // A history refresh should not hide a completed test result.
    }
  }, [workflowId]);

  useEffect(() => { void loadHistory(); }, [loadHistory]);

  function generateMockLead() {
    const generated = createMockLeadInput(definition);
    setInput(JSON.stringify(generated, null, 2));
    setMockGenerated(true);
    setIssues([]);
    setError("");
    setResult(null);
  }

  async function checkIntegrationReadiness(): Promise<IntegrationCheck[]> {
    setIntegrationCheckError("");
    const requiredProviders = [...new Set(definition.nodes
      .filter((node) => node.type === "trigger" || node.type === "action")
      .map((node) => integrationProviderForNode(node, registryCatalog))
      .filter((provider): provider is string => Boolean(provider)))];

    if (!requiredProviders.length) {
      const empty: IntegrationCheck[] = [];
      setIntegrationChecks(empty);
      setCheckedAt(new Date().toISOString());
      return empty;
    }

    let integrations: Integration[] = [];
    let googleConnections: GoogleConnection[] = [];
    try {
      const requests: Promise<Response>[] = [
        fetch("/api/integrations/workspace", { cache: "no-store" }),
      ];
      if (requiredProviders.some((provider) => GOOGLE_PRODUCT_BY_NODE[provider])) {
        requests.push(fetch("/api/integrations/google/connections", { cache: "no-store" }));
      }
      const responses = await Promise.all(requests);
      const integrationResponse = responses[0];
      const integrationData = await integrationResponse.json();
      if (!integrationResponse.ok) throw new Error(integrationData.error || "Could not load workspace connections.");
      integrations = Array.isArray(integrationData.integrations) ? integrationData.integrations : [];
      if (responses[1]) {
        const googleData = await responses[1].json();
        if (!responses[1].ok) throw new Error(googleData.error || "Could not load Google workspace connections.");
        googleConnections = Array.isArray(googleData.connections) ? googleData.connections : [];
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not load workspace connections.";
      setIntegrationCheckError(message);
      const failed = requiredProviders.map((provider) => ({
        provider, label: integrationLabel(provider), status: "failed" as const, message,
      }));
      setIntegrationChecks(failed);
      setCheckedAt(new Date().toISOString());
      return failed;
    }

    const checks: IntegrationCheck[] = [];
    for (const provider of requiredProviders) {
      const googleProduct = GOOGLE_PRODUCT_BY_NODE[provider];
      if (googleProduct) {
        const matches = googleConnections
          .filter((item) => item.product === googleProduct)
          .sort((a, b) => {
            const aReady = a.status === "connected" && a.last_test_status === "passed" ? 1 : 0;
            const bReady = b.status === "connected" && b.last_test_status === "passed" ? 1 : 0;
            return bReady - aReady || String(b.created_at || "").localeCompare(String(a.created_at || ""));
          });
        const connection = matches[0];
        if (!connection) {
          checks.push({
            provider,
            label: integrationLabel(provider),
            status: "missing",
            message: "No saved Google " + googleProduct + " account was found in this workspace.",
          });
          continue;
        }
        try {
          const response = await fetch("/api/integrations/google/connections", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ connectionId: connection.id }),
          });
          const data = await response.json();
          checks.push({
            provider,
            label: connection.account_email,
            status: response.ok && data.ok === true ? "connected" : "failed",
            message: data.message || data.error || (response.ok ? "Google account and product scope verified." : "Google connection check failed."),
          });
        } catch {
          checks.push({
            provider,
            label: connection.account_email,
            status: "failed",
            message: "The Google read-only account and scope check could not be completed. No workflow action was dispatched.",
          });
        }
        continue;
      }

      if (!READ_ONLY_TEST_PROVIDERS.has(provider)) {
        checks.push({
          provider,
          label: integrationLabel(provider),
          status: "unsupported",
          message: "Rexnora has no registered read-only credential check for this provider. No credential request was made.",
        });
        continue;
      }
      const matches = integrations
        .filter((item) => item.provider === provider)
        .sort((a, b) => {
          const aReady = a.status === "connected" && a.last_test_status === "passed" ? 1 : 0;
          const bReady = b.status === "connected" && b.last_test_status === "passed" ? 1 : 0;
          return bReady - aReady || String(b.updated_at || "").localeCompare(String(a.updated_at || ""));
        });
      const connection = matches[0];
      if (!connection) {
        checks.push({
          provider,
          label: integrationLabel(provider),
          status: "missing",
          message: "No saved " + integrationLabel(provider) + " connection was found in this workspace.",
        });
        continue;
      }
      try {
        const resendCheck = provider === "resend";
        const response = await fetch(resendCheck
          ? "/api/integrations/workspace/resend/test"
          : "/api/integrations/workspace/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(resendCheck
            ? { connectionId: connection.id }
            : { provider, integrationId: connection.id }),
        });
        const data = await response.json();
        const connectionReady = resendCheck
          ? data.credentialValid === true && data.senderDomainVerified === true
          : data.ok === true;
        checks.push({
          provider,
          label: connection.display_name || integrationLabel(provider),
          status: response.ok && connectionReady ? "connected" : "failed",
          message: data.message || data.error || (response.ok ? "Read-only credential check passed." : "Credential check failed."),
        });
      } catch {
        checks.push({
          provider,
          label: connection.display_name || integrationLabel(provider),
          status: "failed",
          message: "The read-only credential check could not be completed. No workflow action was dispatched.",
        });
      }
    }
    setIntegrationChecks(checks);
    setCheckedAt(new Date().toISOString());
    return checks;
  }

  async function runTest() {
    if (running || hasUnsavedChanges) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch {
      setError("Sample lead data must be valid JSON.");
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("Sample lead data must be a JSON object.");
      return;
    }

    const preflight = validateWorkflowForMockTest(definition, registryCatalog, parsed as Record<string, unknown>);
    setIssues(preflight);
    if (preflight.length) {
      setError("Fix the configuration issues below before running the mock test.");
      setResult(null);
      return;
    }

    setRunning(true);
    setError("");
    setResult(null);
    setIntegrationChecks([]);
    setIntegrationCheckError("");
    try {
      await checkIntegrationReadiness();
      const response = await fetch("/api/workflows/" + workflowId + "/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "dry_run", input: parsed }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not test this workflow.");
      if (data.sideEffectsPerformed !== false || data.result?.sideEffectsPerformed !== false) {
        throw new Error("Rexnora could not confirm the zero-side-effect guarantee. The run report was withheld.");
      }
      if (data.persisted !== true) throw new Error("The simulation completed but its execution report was not recorded.");
      setResult(data.result as RunResult);
      setVersion(data.run?.workflow_version ?? null);
      await loadHistory();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not test this workflow.");
    } finally {
      setRunning(false);
    }
  }

  const simulatedCount = result?.steps.filter((step) => step.status === "simulated").length ?? 0;
  const skippedCount = result?.steps.filter((step) => step.status === "skipped").length ?? 0;
  const failedCount = result?.steps.filter((step) => step.status === "failed").length ?? 0;
  const readyCount = integrationChecks.filter((check) => check.status === "connected").length;
  const notReadyCount = integrationChecks.length - readyCount;

  return (
    <section id="workflow-safe-mock-test-panel" className="dry-run-panel" aria-labelledby="dry-run-title" tabIndex={-1}>
      <div className="dry-run-heading">
        <div>
          <span className="panel-kicker">MOCK + CONNECTED CHECK</span>
          <h2 id="dry-run-title">Configure and test safely</h2>
          <p>Rexnora checks configuration and saved connection credentials, then simulates the graph. No email, message, record, or live workflow action is sent.</p>
        </div>
        <span className="dry-run-badge">NO LIVE ACTIONS</span>
      </div>

      <div className="mock-test-toolbar">
        <div>
          <strong>Mock lead data</strong>
          <p>Generate a deterministic sample lead, or edit the JSON to test your own payload shape.</p>
        </div>
        <button type="button" className="mock-generate-button" onClick={generateMockLead} disabled={running}>
          Generate mock lead
        </button>
      </div>
      <label htmlFor="dry-run-input">Sample input · JSON object</label>
      <textarea id="dry-run-input" rows={8} spellCheck={false} value={input} onChange={(event) => {
        setInput(event.target.value);
        setMockGenerated(false);
        setIssues([]);
        setResult(null);
      }} />
      {mockGenerated && <p className="dry-run-hint">Rexnora-generated synthetic data. The sample uses reserved example.test email data and is not a real lead.</p>}
      {hasUnsavedChanges && <p className="dry-run-hint">Save your latest workflow changes before running this test. The current graph is not yet the saved version.</p>}
      {error && <p className="dry-run-error" role="alert">{error}</p>}

      {issues.length > 0 && <div className="mock-validation-errors" role="alert" aria-label="Configuration validation errors">
        <strong>{issues.length} configuration issue{issues.length === 1 ? "" : "s"} need attention</strong>
        <ul>{issues.map((issue, index) => <li key={issue.nodeId + "-" + issue.field + "-" + index}>
          <b>{issue.nodeId}</b><span>{issue.field}: {issue.message}</span>
        </li>)}</ul>
      </div>}

      <div className="mock-test-actions">
        <button className="builder-run dry-run-submit" type="button" onClick={() => void runTest()} disabled={running || hasUnsavedChanges}>
          {running ? "Checking connections and simulating…" : "▶ Run connected mock test"}
        </button>
        <span>Configuration validation → read-only connection checks → dry-run simulation</span>
      </div>
      <p className="dry-run-hint">Quota note: every saved mock run uses one workflow execution from the workspace allowance. No AI generation credits are used by the mock-data generator.</p>

      {integrationChecks.length === 0 && checkedAt && <p className="dry-run-hint">No external integrations are required by this workflow. Its actions are internal registry operations.</p>}
      {integrationChecks.length > 0 && <div className="mock-integration-results" aria-live="polite">
        <div className="panel-add-heading">
          <strong>Integration readiness</strong>
          <span>{readyCount} ready · {notReadyCount} need attention</span>
        </div>
        <ul>{integrationChecks.map((check) => <li key={check.provider} className={"mock-integration-" + check.status}>
          <span className="mock-integration-mark">{check.status === "connected" ? "✓" : check.status === "missing" ? "–" : "!"}</span>
          <span><b>{check.label}</b><small>{check.message}</small></span>
          <em>{check.status === "connected" ? "READY" : check.status === "missing" ? "MISSING" : check.status === "unsupported" ? "UNVERIFIED" : "FAILED"}</em>
        </li>)}</ul>
        {checkedAt && <p className="dry-run-hint">Checked {new Date(checkedAt).toLocaleTimeString()}. Credential probes do not invoke workflow actions or change provider business data. They may refresh an expiring token and update Rexnora&apos;s internal connection-verification metadata.</p>}
      </div>}
      {integrationCheckError && <p className="dry-run-error" role="alert">{integrationCheckError}</p>}

      {emailPreviews.length > 0 && <div className="mock-email-previews">
        <div className="panel-add-heading"><strong>Email draft preview</strong><span>Preview only · never sent</span></div>
        {emailPreviews.map((preview) => <article key={preview.nodeId}>
          <div><b>To</b><span>{preview.to || "Not configured"}</span></div>
          <div><b>Subject</b><span>{preview.subject || "Not configured"}</span></div>
          <pre>{preview.text || "No message body configured."}</pre>
          {preview.unresolved.length > 0 && <p className="dry-run-error">Unresolved preview variables: {preview.unresolved.join(", ")}</p>}
        </article>)}
      </div>}

      {result && <div className="dry-run-results" role="status">
        <div className="dry-run-results-heading">
          <strong>{result.status === "succeeded" ? "Mock run passed" : "Mock run failed"}</strong>
          <span>{version ? "Version " + version + " · " : ""}{result.steps.length} steps</span>
        </div>
        <div className="mock-run-summary">
          <div><b>{simulatedCount}</b><span>Simulated</span></div>
          <div><b>{skippedCount}</b><span>Branch skipped</span></div>
          <div><b>{failedCount}</b><span>Failed</span></div>
          <div><b>{readyCount}/{integrationChecks.length}</b><span>Connections ready</span></div>
        </div>
        <ol>{result.steps.map((step) => <li key={step.stepId} className={"run-step-" + step.status}>
          <span className="run-step-mark">{step.status === "skipped" ? "–" : step.status === "failed" ? "!" : "✓"}</span>
          <span><strong>{step.title}</strong><small>{step.type} · {step.status}{step.conditionMatched === undefined ? "" : step.conditionMatched ? " · condition matched" : " · condition did not match"}</small><small>{step.message}</small></span>
        </li>)}</ol>
        <div className="mock-side-effect-proof">
          <strong>Workflow side effects: ZERO</strong>
          <p>Confirmed by the server dry-run response. Provider action handlers were not called; no email or message was sent, no external record was created, and no workflow was dispatched live. Read-only connection probes may refresh an expiring auth token or update verification metadata, but they do not create or change provider business data.</p>
        </div>
        {integrationChecks.length > 0 && notReadyCount > 0 && <p className="dry-run-hint">The simulation can pass while a connection is missing or unverified. Resolve those connection items before activating this workflow.</p>}
      </div>}

      <div className="run-history">
        <div className="panel-add-heading"><strong>Run history</strong><span>Saved simulations and prior runs</span></div>
        {history.length ? <ol>{history.slice(0, 6).map((run) => <li key={run.id}>
          <span className={"run-history-status " + (run.status === "succeeded" ? "status-ok" : "status-failed")}>{run.status === "succeeded" ? "✓" : "!"}</span>
          <span className="run-history-copy"><strong>{run.mode === "live" ? "Prior live run" : "Mock dry-run"} · Version {run.workflow_version}</strong><small>{run.steps?.length ?? 0} steps · {run.duration_ms} ms</small><time dateTime={run.created_at}>{new Date(run.created_at).toLocaleString()}</time></span>
        </li>)}</ol> : <p className="version-empty">Mock test results will appear here.</p>}
      </div>
    </section>
  );
}
