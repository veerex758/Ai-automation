"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import DashboardSidebar from "../../dashboard-sidebar";
import "../playbooks.css";

type RegistryStep = {
  id: string;
  nodeId: string;
  operationId: string;
  kind: "trigger" | "action";
  input: Record<string, unknown>;
};
type WorkflowNode = {
  id: string;
  type: "trigger" | "action" | "condition";
  title: string;
  description?: string;
};
type GeneratedDraft = {
  definition?: { version: 1; nodes: WorkflowNode[]; edges?: Array<Record<string, unknown>> };
  registrySteps?: RegistryStep[];
  summary?: string;
  error?: string;
  errorCode?: string;
};
type GenerationValidationIssue = {
  path: string;
  code: string;
};
type GenerationDiagnostics = {
  requestId: string;
  errorCode: string;
  provider: string;
  model?: string;
  providerStatus?: number;
  providerReason?: string;
  providerType?: string;
  providerParam?: string;
  providerMessageCategory?: string;
  providerMessageCode?: string;
  providerRequestId?: string;
  providerMessage?: string;
  validationIssues?: GenerationValidationIssue[];
};
type RetryRequest = {
  prompt: string;
  crmProvider: "pipedrive" | "zoho_crm" | "freshsales";
  operationId: string;
  retryAfterSeconds: number;
};
const RETRYABLE_GATEWAY_ERRORS = new Set([
  "AI_PROVIDER_OVERLOADED",
  "AI_RATE_LIMITED",
  "AI_PROVIDER_COOLDOWN",
  "AI_PROVIDER_CIRCUIT_UNAVAILABLE",
  "AI_TIMEOUT",
  "AI_PROVIDER_UNAVAILABLE",
  "AI_USAGE_METERING_UNAVAILABLE",
  "AI_USAGE_SETTLEMENT_UNKNOWN",
  "AI_OPERATION_IN_PROGRESS",
]);
type Rule = { id: string; nodeId: string; name: string; rationale: string };
type ActionPolicy = {
  stepId: string;
  nodeId: string;
  operationId: string;
  permission: "auto" | "ask_first" | "never";
};

async function responseJson<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = result && typeof result === "object" && "error" in result ? String(result.error) : "The request could not be completed.";
    throw new Error(message);
  }
  return result as T;
}

export default function NewPlaybookPage() {
  const router = useRouter();
  const [outcome, setOutcome] = useState("Handle every new property enquiry: qualify the lead, notify the agency, send an approved WhatsApp template only with explicit consent, sync the selected CRM, create agent tasks, and support inspection booking and 90-day follow-up.");
  const [crmProvider, setCrmProvider] = useState<"pipedrive" | "zoho_crm" | "freshsales">("pipedrive");
  const [draft, setDraft] = useState<GeneratedDraft | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [policies, setPolicies] = useState<ActionPolicy[]>([]);
  const [confidence, setConfidence] = useState(0.8);
  const [reviewMissingFields, setReviewMissingFields] = useState(true);
  const [reviewUnmatchedRules, setReviewUnmatchedRules] = useState(true);
  const [reviewProviderFailures, setReviewProviderFailures] = useState(true);
  const [error, setError] = useState("");
  const [diagnostics, setDiagnostics] = useState<GenerationDiagnostics | null>(null);
  const [notice, setNotice] = useState("");
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retryRequest, setRetryRequest] = useState<RetryRequest | null>(null);

  async function generateDraft(prompt: string, selectedCrmProvider: typeof crmProvider, retryOperationId?: string) {
    if (!prompt.trim() || generating) return;
    const operationId = retryOperationId ?? window.crypto.randomUUID();
    setGenerating(true);
    setError("");
    setDiagnostics(null);
    setNotice("");
    setDraft(null);
    setRetryRequest(null);
    try {
      const response = await fetch("/api/ai/generate-workflow", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "Idempotency-Key": operationId },
        body: JSON.stringify({
          prompt: prompt.trim(),
          starterType: "real_estate",
          crmProvider: selectedCrmProvider,
        }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const failure = payload && typeof payload === "object"
          ? payload as { error?: unknown; errorCode?: unknown; diagnostics?: unknown; validationIssues?: unknown } : {};
        const errorCode = typeof failure.errorCode === "string" ? failure.errorCode : "";
        const details = failure.diagnostics;
        const validationIssues = Array.isArray(failure.validationIssues)
          ? failure.validationIssues.slice(0, 8).flatMap((candidate) => {
              if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
              const issue = candidate as Record<string, unknown>;
              if (typeof issue.path !== "string" || !/^[A-Za-z0-9_.-]{1,120}$/.test(issue.path)) return [];
              if (typeof issue.code !== "string" || !/^[A-Za-z0-9_]{1,60}$/.test(issue.code)) return [];
              return [{ path: issue.path, code: issue.code }];
            })
          : [];
        if (details && typeof details === "object" &&
            "requestId" in details && typeof (details as { requestId?: unknown }).requestId === "string" &&
            "provider" in details && typeof (details as { provider?: unknown }).provider === "string") {
          setDiagnostics({
            ...(details as GenerationDiagnostics),
            ...(validationIssues.length ? { validationIssues } : {}),
          });
        }
        const retryAfterHeader = Number(response.headers.get("Retry-After") || 0);
        if (RETRYABLE_GATEWAY_ERRORS.has(errorCode)) {
          setRetryRequest({
            prompt,
            crmProvider: selectedCrmProvider,
            operationId,
            retryAfterSeconds: Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
              ? Math.min(300, Math.ceil(retryAfterHeader))
              : 0,
          });
        }
        throw new Error(typeof failure.error === "string"
          ? failure.error
          : "The request could not be completed. No Playbook draft was saved.");
      }
      const generated = payload as GeneratedDraft;
      if (!generated.definition || !Array.isArray(generated.definition.nodes) ||
          !Array.isArray(generated.registrySteps) || generated.registrySteps.length === 0) {
        throw new Error("The AI provider did not return a complete registered workflow. No Playbook draft was saved.");
      }
      const hasStep = (nodeId: string, operationId: string, kind: "trigger" | "action") =>
        generated.registrySteps!.some((step) => step.kind === kind && step.nodeId === nodeId && step.operationId === operationId);
      const hasIntake = hasStep("webhooks", "receive_event", "trigger") || hasStep("manual", "start", "trigger");
      const crmSteps = generated.registrySteps.filter((step) =>
        step.kind === "action" && ["pipedrive", "zoho_crm", "freshsales"].includes(step.nodeId)
      );
      const selectedCrmSteps = crmSteps.filter((step) => step.nodeId === selectedCrmProvider);
      const crmSearchIndex = generated.registrySteps.findIndex((step) =>
        step.kind === "action" && step.nodeId === selectedCrmProvider && step.operationId === "search_contacts"
      );
      const crmCreateIndex = generated.registrySteps.findIndex((step) =>
        step.kind === "action" && step.nodeId === selectedCrmProvider && step.operationId === "execute"
      );
      const requiredActionsPresent =
        hasStep("gemini", "qualify_real_estate_lead", "action") &&
        hasStep("if", "evaluate", "action") &&
        hasStep("email", "send_email", "action");
      const whatsappSteps = generated.registrySteps.filter((step) => step.nodeId === "whatsapp_business");
      const optionalWhatsAppValid = whatsappSteps.length === 0 ||
        (whatsappSteps.length === 1 && whatsappSteps[0].kind === "action" &&
          whatsappSteps[0].operationId === "send_template");
      const missingRequirements: string[] = [];
      if (!hasIntake) missingRequirements.push("an intake trigger");
      if (!hasStep("gemini", "qualify_real_estate_lead", "action")) {
        missingRequirements.push("Gemini real-estate qualification");
      }
      if (!hasStep("if", "evaluate", "action")) missingRequirements.push("an IF rule");
      if (!hasStep("email", "send_email", "action")) missingRequirements.push("the approved agency email action");
      if (!optionalWhatsAppValid) {
        missingRequirements.push("at most one whatsapp_business.send_template action (or omit WhatsApp)");
      }
      if (selectedCrmSteps.length !== 2 || crmSteps.length !== 2 ||
          crmSearchIndex < 0 || crmCreateIndex <= crmSearchIndex) {
        missingRequirements.push(
          selectedCrmProvider.replaceAll("_", " ") + " exact-email search followed by contact creation"
        );
      }
      if (!requiredActionsPresent || missingRequirements.length > 0) {
        throw new Error(
          "The real-estate starter is incomplete. Missing or invalid: " + missingRequirements.join(", ") +
          ". WhatsApp is optional; when included, it must use the approved consent-gated template action. No draft was saved."
        );
      }
      const generatedRules = generated.definition.nodes
        .filter((node) => node.type === "condition")
        .map((node, index) => ({
          id: node.id,
          nodeId: node.id,
          name: node.title?.trim() || "Business rule " + (index + 1),
          rationale: node.description?.trim() || "",
        }));
      const generatedPolicies = generated.registrySteps
        .filter((step) => step.kind === "action" && !["if", "switch"].includes(step.nodeId))
        .map((step) => ({
          stepId: step.id,
          nodeId: step.nodeId,
          operationId: step.operationId,
          permission: step.nodeId === "gemini" ? "auto" as const : "ask_first" as const,
        }));
      setRules(generatedRules);
      setPolicies(generatedPolicies);
      setDraft(generated);
      setNotice("Draft generated. Review every rule and action permission before saving.");
    } catch (cause) {
      if (cause instanceof TypeError) {
        setRetryRequest({
          prompt,
          crmProvider: selectedCrmProvider,
          operationId,
          retryAfterSeconds: 0,
        });
      }
      setError(cause instanceof Error ? cause.message : "Playbook generation failed safely.");
    } finally {
      setGenerating(false);
    }
  }

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await generateDraft(outcome.trim(), crmProvider);
  }

  async function saveDraft() {
    if (!draft?.definition || !draft.registrySteps || saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const playbook = {
        schema: "rexnora.playbook",
        schemaVersion: 1,
        goal: { industry: "real_estate", outcome: outcome.trim() },
        rules,
        actionPolicies: policies,
        review: {
          confidenceThreshold: confidence,
          reviewMissingFields,
          reviewWhenNoRuleMatches: reviewUnmatchedRules,
          reviewProviderFailures,
        },
      };
      const definition = { ...draft.definition, playbook };
      const response = await fetch("/api/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({
          name: "Qualify property enquiries",
          description: (draft.summary || outcome).slice(0, 500),
          status: "draft",
          definition,
          registrySteps: draft.registrySteps,
        }),
      });
      const created = await responseJson<{ workflow?: { id: string } }>(response);
      if (!created.workflow?.id) throw new Error("Rexnora did not confirm the Playbook draft was saved.");
      router.push("/dashboard/playbooks/" + encodeURIComponent(created.workflow.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this Playbook draft.");
    } finally {
      setSaving(false);
    }
  }

  return <main className="app-shell playbook-shell">
    <DashboardSidebar activePage="playbooks" />
    <section className="dashboard-main">
      <header className="dashboard-topbar">
        <div className="breadcrumbs">Workspace <span>/</span><Link href="/dashboard/playbooks">Playbooks</Link><span>/</span><strong>New</strong></div>
        <span className="environment-badge">Draft setup · no execution</span>
      </header>
      <div className="dashboard-content playbook-content">
        <div className="playbook-heading">
          <div className="playbook-eyebrow">REXNORA PLAYBOOKS · REAL ESTATE</div>
          <h1>What outcome should Rexnora handle?</h1>
          <p>Describe the business result. Rexnora will propose a process, then let you review the rules and every action before saving.</p>
          <p className="playbook-footnote"><Link href="/dashboard/ai-assistant">Prefer a conversation? Describe the automation to Rexnora and review its registered draft ↗</Link></p>
        </div>

        <div className="playbook-steps" aria-label="Setup steps">
          <div className={draft ? "playbook-step complete" : "playbook-step active"}><span>1</span><div><strong>Describe the outcome</strong><small>Tell Rexnora what your agency needs.</small></div></div>
          <div className={draft ? "playbook-step active" : "playbook-step"}><span>2</span><div><strong>Review decisions</strong><small>Choose what can happen automatically.</small></div></div>
          <div className="playbook-step"><span>3</span><div><strong>Save a draft</strong><small>Nothing is activated or executed.</small></div></div>
        </div>

        {error && <div className="playbook-alert error" role="alert">
          <p>{error}</p>
          {diagnostics && <details className="playbook-generation-diagnostics">
            <summary>Technical diagnostics · {diagnostics.requestId}</summary>
            <dl>
              <dt>Rexnora error code</dt><dd>{diagnostics.errorCode}</dd>
              <dt>Provider</dt><dd>{diagnostics.provider}</dd>
              {diagnostics.model && <><dt>Model</dt><dd>{diagnostics.model}</dd></>}
              {diagnostics.providerStatus !== undefined && <><dt>HTTP status</dt><dd>{diagnostics.providerStatus}</dd></>}
              {diagnostics.providerReason && <><dt>Provider reason</dt><dd>{diagnostics.providerReason}</dd></>}
              {diagnostics.providerType && <><dt>Provider error type</dt><dd>{diagnostics.providerType}</dd></>}
              {diagnostics.providerParam && <><dt>Rejected parameter</dt><dd>{diagnostics.providerParam}</dd></>}
              {diagnostics.providerMessageCategory && <><dt>Provider rejection category</dt><dd>{diagnostics.providerMessageCategory}</dd></>}
              {diagnostics.providerMessageCode && <><dt>Provider rejection code</dt><dd>{diagnostics.providerMessageCode}</dd></>}
              {diagnostics.providerRequestId && <><dt>Provider request ID</dt><dd>{diagnostics.providerRequestId}</dd></>}
              {diagnostics.providerMessage && <><dt>Provider message</dt><dd>{diagnostics.providerMessage}</dd></>}
              {diagnostics.validationIssues && diagnostics.validationIssues.length > 0 && <>
                <dt>Workflow validation findings</dt>
                <dd><ul>{diagnostics.validationIssues.map((issue, index) => (
                  <li key={issue.path + ":" + issue.code + ":" + index}>{issue.path}: {issue.code}</li>
                ))}</ul></dd>
              </>}
            </dl>
          </details>}
        </div>}
        {retryRequest && <div className="playbook-retry" role="group" aria-label="Retry AI generation"><p>{retryRequest.retryAfterSeconds > 0 ? `The provider asked us to wait about ${retryRequest.retryAfterSeconds} seconds before retrying.` : "The provider failure did not charge an AI credit. You can retry the same request."}</p><button className="playbook-primary" type="button" onClick={() => void generateDraft(retryRequest.prompt, retryRequest.crmProvider, retryRequest.operationId)} disabled={generating}>{generating ? "Retrying generation…" : "Retry AI generation"}</button></div>}
        {notice && <div className="playbook-alert" role="status">{notice}</div>}

        <section className="playbook-panel">
          <div className="playbook-panel-heading"><span>01</span><div><h2>Business outcome</h2><p>Write what should improve for your agency, not a list of software steps.</p></div></div>
          <form onSubmit={generate}>
            <label className="playbook-field-label" htmlFor="playbook-outcome">What should Rexnora achieve?</label>
            <textarea id="playbook-outcome" value={outcome} onChange={(event) => setOutcome(event.target.value)} maxLength={240} rows={3} required />
            <label className="playbook-field-label" htmlFor="playbook-crm-provider" style={{ marginTop: 18 }}>CRM to include in this starter</label>
            <select id="playbook-crm-provider" value={crmProvider} onChange={(event) => setCrmProvider(event.target.value as typeof crmProvider)} style={{ width: "100%", boxSizing: "border-box", marginTop: 8, border: "1px solid #334253", background: "#0c1219", borderRadius: 8, color: "#edf2f8", padding: 12, fontSize: 12 }}>
              <option value="pipedrive">Pipedrive</option>
              <option value="zoho_crm">Zoho CRM</option>
              <option value="freshsales">Freshsales</option>
            </select>
            <div className="playbook-form-footer"><span>{outcome.length}/240 · Real-estate agencies</span><button className="playbook-primary" type="submit" disabled={generating || !outcome.trim()}>{generating ? "Preparing your draft…" : "Create full starter draft"} <span>→</span></button></div>
          </form>
          <p className="playbook-footnote">The starter includes speed-to-lead, Gemini qualification, agency email, consent-gated WhatsApp and your selected CRM. Inspection booking, the five-step 90-day email drip and back-office tasks run through Rexnora’s dedicated Operations and lead pipeline. This screen saves an inactive draft only; connect and test providers, select workspace accounts and approve actions before activation.</p>
        </section>

        {draft?.definition && draft.registrySteps && <section className="playbook-review">
          <div className="playbook-review-heading"><div><div className="playbook-eyebrow">02 · REVIEW BEFORE SAVING</div><h2>Your proposed process</h2><p>{draft.summary || "Review the proposed conditions and actions. Change permissions to match your agency's policy."}</p></div><span className="playbook-draft-tag">Inactive draft</span></div>

          <section className="playbook-panel">
            <div className="playbook-panel-heading"><span>A</span><div><h3>Business rules</h3><p>Each rule is linked to a condition in the generated process. The condition itself remains the source of truth.</p></div></div>
            {rules.length ? <div className="playbook-rule-list">{rules.map((rule, index) => <article className="playbook-rule-card" key={rule.nodeId}>
              <div className="playbook-rule-index">{String(index + 1).padStart(2, "0")}</div>
              <div className="playbook-rule-fields">
                <label>Rule name<input value={rule.name} maxLength={100} onChange={(event) => setRules((current) => current.map((item) => item.nodeId === rule.nodeId ? { ...item, name: event.target.value } : item))} /></label>
                <label>Why this matters<textarea rows={2} maxLength={240} value={rule.rationale} onChange={(event) => setRules((current) => current.map((item) => item.nodeId === rule.nodeId ? { ...item, rationale: event.target.value } : item))} /></label>
              </div>
            </article>)}</div> : <div className="playbook-empty">Gemini did not add a conditional rule. You can save this simple process, or change the outcome and generate a more specific rule-based draft.</div>}
          </section>

          <section className="playbook-panel">
            <div className="playbook-panel-heading"><span>B</span><div><h3>What may each action do?</h3><p>Choose an explicit permission. External actions default to Ask me first.</p></div></div>
            {policies.length ? <div className="playbook-action-list">{policies.map((policy) => {
              const node = draft.definition!.nodes.find((item) => item.id === policy.stepId);
              const title = node?.title || policy.operationId.replaceAll("_", " ");
              return <article className="playbook-action-card" key={policy.stepId}>
                <div className="playbook-action-copy"><strong>{title}</strong><small>{policy.nodeId} · {policy.operationId}</small></div>
                <label><span>Permission</span><select value={policy.permission} onChange={(event) => setPolicies((current) => current.map((item) => item.stepId === policy.stepId ? { ...item, permission: event.target.value as ActionPolicy["permission"] } : item))}>
                  <option value="auto">Auto — after all checks</option>
                  <option value="ask_first">Ask me first</option>
                  <option value="never">Never allow</option>
                </select></label>
              </article>;
            })}</div> : <div className="playbook-empty">This draft has no registered actions. It cannot perform external work until an action is configured.</div>}
          </section>

          <section className="playbook-panel">
            <div className="playbook-panel-heading"><span>C</span><div><h3>When should a person review?</h3><p>Uncertain or incomplete enquiries should not be silently routed.</p></div></div>
            <label className="playbook-threshold"><span><strong>Minimum AI confidence</strong><small>Below this value, the enquiry needs review.</small></span><input type="number" min="0" max="1" step="0.05" value={confidence} onChange={(event) => setConfidence(Math.min(1, Math.max(0, Number(event.target.value))))} /></label>
            <div className="playbook-checks">
              <label><input type="checkbox" checked={reviewMissingFields} onChange={(event) => setReviewMissingFields(event.target.checked)} /> Review enquiries with missing required details</label>
              <label><input type="checkbox" checked={reviewUnmatchedRules} onChange={(event) => setReviewUnmatchedRules(event.target.checked)} /> Review when no business rule matches</label>
              <label><input type="checkbox" checked={reviewProviderFailures} onChange={(event) => setReviewProviderFailures(event.target.checked)} /> Review failed integrations and delivery attempts</label>
            </div>
          </section>

          <div className="playbook-save-row">
            <div><strong>Save as a draft</strong><small>Permissions are stored with this version. Open the Control Room to test and activate it after the server verifies the saved version, provider connections, permissions and runtime safety gates.</small></div>
            <button className="playbook-primary" type="button" disabled={saving || !outcome.trim() || policies.some((policy) => !policy.permission)} onClick={() => void saveDraft()}>{saving ? "Saving draft…" : "Save Playbook draft"} <span>→</span></button>
          </div>
        </section>}

        <div className="playbook-bottom-links"><Link href="/dashboard/real-estate">Open real-estate leads ↗</Link><span>Advanced graph editing remains available after a draft is saved.</span></div>
      </div>
    </section>
  </main>;
}
