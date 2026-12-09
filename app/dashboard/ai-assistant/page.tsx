"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import DashboardSidebar from "../dashboard-sidebar";
import builderUtils from "@/lib/workflows/conversational-builder.cjs";
import "./assistant.css";

type Message = { id: string; role: "assistant" | "user"; content: string };
type WorkflowNode = {
  id: string; type: "trigger" | "action" | "condition"; title: string; description?: string;
  registryNodeId?: string; registryOperationId?: string;
};
type RegistryStep = { id: string; nodeId: string; operationId: string; kind: "trigger" | "action"; input: Record<string, unknown> };
type GeneratedDraft = {
  status?: "ready" | "needs_clarification";
  clarificationQuestions?: string[];
  definition?: { version: 1; nodes: WorkflowNode[]; edges?: Array<{ id: string; source: string; target: string; label: "next" | "true" | "false" }> };
  registrySteps?: RegistryStep[]; summary?: string; saved?: boolean; executed?: boolean;
};
type WorkflowFeasibility = {
  reasons?: string[];
  recommendation?: string;
  suggestedSimplification?: string;
};
type DraftAnalysis = {
  missingConnections: Array<{ provider: string; nodeId: string; name: string }>;
  missingVariables: Array<{ stepId: string; nodeId: string; operationId: string; field: string; label: string; required: boolean }>;
  connectionStatusAvailable: boolean;
};
type JsonPayload = Record<string, unknown>;
type MonitorRun = {
  id: string;
  workflowName: string;
  status: string;
  createdAt: string;
  failure?: { title: string; summary: string; recommendedAction: string; stepTitle?: string };
};
const GOOGLE_NODE_PRODUCTS: Record<string, string> = {
  gmail: "gmail",
  google_sheets: "sheets",
  google_drive: "drive",
  google_calendar: "calendar",
  google_docs: "docs",
  google_forms: "forms",
  youtube: "youtube",
  google_contacts: "contacts",
};
const { analyzeDraftRequirements, createDraftSavePayload } = builderUtils;

const welcomeMessage: Message = {
  id: "rexnora-welcome",
  role: "assistant",
  content: "Tell me the task you want to automate in plain language. I’ll work out the trigger, steps and decisions, ask for important missing details, and turn it into a structured draft. Nothing will run or activate from this conversation.",
};

async function readJson(response: Response): Promise<JsonPayload> {
  return await response.json().catch(() => ({})) as JsonPayload;
}
function suggestedName(prompt: string): string {
  const cleaned = prompt.replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
  return cleaned ? (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)).slice(0, 80) : "New automation";
}
function planExplanation(definition: NonNullable<GeneratedDraft["definition"]>): string {
  const nodes = definition.nodes || [];
  const trigger = nodes.find((node) => node.type === "trigger");
  const actions = nodes.filter((node) => node.type === "action");
  const conditions = nodes.filter((node) => node.type === "condition");
  let result = trigger ? "Starts with " + trigger.title.toLowerCase() : "The trigger is not clear yet";
  if (actions.length) result += ", then " + actions.map((node) => node.title).join(" → ");
  if (conditions.length) result += ". Includes " + conditions.length + " decision " + (conditions.length === 1 ? "point" : "points");
  return result + ".";
}

export default function ConversationalAutomationBuilderPage() {
  const router = useRouter();
  const [messages, setMessages] = useState<Message[]>([welcomeMessage]);
  const [input, setInput] = useState("");
  const [draft, setDraft] = useState<GeneratedDraft | null>(null);
  const [analysis, setAnalysis] = useState<DraftAnalysis | null>(null);
  const [draftName, setDraftName] = useState("New automation");
  const [lastPrompt, setLastPrompt] = useState("");
  const [generating, setGenerating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [monitorRuns, setMonitorRuns] = useState<MonitorRun[]>([]);
  const [monitorLoading, setMonitorLoading] = useState(true);
  const [monitorError, setMonitorError] = useState("");
  const [monitorRefresh, setMonitorRefresh] = useState(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const explanation = useMemo(() => draft?.definition ? planExplanation(draft.definition) : "", [draft]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, generating, draft]);

  useEffect(() => {
    let active = true;
    setMonitorLoading(true);
    setMonitorError("");
    fetch("/api/activity", { cache: "no-store" })
      .then(async (response) => {
        const payload = await readJson(response);
        if (!response.ok) throw new Error(typeof payload.error === "string" ? payload.error : "Run monitoring is unavailable.");
        if (active) setMonitorRuns(Array.isArray(payload.runs) ? payload.runs as MonitorRun[] : []);
      })
      .catch((cause) => {
        if (active) setMonitorError(cause instanceof Error ? cause.message : "Run monitoring is unavailable.");
      })
      .finally(() => { if (active) setMonitorLoading(false); });
    return () => { active = false; };
  }, [monitorRefresh]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      setMonitorRefresh((value) => value + 1);
    }, 60_000);
    return () => window.clearInterval(interval);
  }, []);

  const recentFailures = useMemo(
    () => monitorRuns.filter((run) => run.status === "failed").slice(0, 3),
    [monitorRuns],
  );

  async function generateWorkflow(prompt: string, conversation: Message[]) {
    setGenerating(true);
    setDraft(null);
    setAnalysis(null);
    setError("");
    setNotice("");
    setLastPrompt(prompt);
    const progress = [...conversation, {
      id: "assistant-generating-" + Date.now(),
      role: "assistant" as const,
      content: "I have enough detail to build a first version. I’m mapping your request to Rexnora’s registered operations and checking the workflow structure.",
    }];
    setMessages(progress);
    try {
      const response = await fetch("/api/ai/generate-workflow", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "Idempotency-Key": window.crypto.randomUUID() },
        body: JSON.stringify({ prompt }),
      });
      const payload = await readJson(response);
      if (!response.ok) {
        if (payload.errorCode === "AI_WORKFLOW_TOO_COMPLEX") {
          const feasibility = payload.feasibility && typeof payload.feasibility === "object"
            ? payload.feasibility as WorkflowFeasibility
            : {};
          const reasons = Array.isArray(feasibility.reasons)
            ? feasibility.reasons.filter((reason): reason is string => typeof reason === "string").slice(0, 4)
            : [];
          const recommendation = typeof feasibility.recommendation === "string" ? feasibility.recommendation : "";
          const simplification = typeof feasibility.suggestedSimplification === "string" ? feasibility.suggestedSimplification : "";
          const guidance = [
            "This request is too complex to build reliably as one workflow.",
            ...(reasons.length ? ["What makes it complex: " + reasons.join(" ")] : []),
            ...(simplification ? ["A safer first version: " + simplification] : []),
            ...(recommendation ? ["Suggested sequence: " + recommendation] : []),
            "No workflow draft was saved, activated or executed. Send a narrower first outcome and Rexnora will build that version.",
          ].join("\n\n");
          setError("");
          setNotice("Rexnora's complexity check recommends starting with a smaller first workflow. No draft was saved.");
          setMessages([...conversation, {
            id: "assistant-simplify-" + Date.now(),
            role: "assistant",
            content: guidance,
          }]);
          return;
        }
        throw new Error(typeof payload.error === "string" ? payload.error : "Rexnora could not generate a safe workflow draft.");
      }
      const generated = payload as unknown as GeneratedDraft;
      if (generated.status === "needs_clarification") {
        const questions = Array.isArray(generated.clarificationQuestions)
          ? generated.clarificationQuestions.filter((question): question is string =>
              typeof question === "string" && question.trim().length >= 8 && question.trim().length <= 400).slice(0, 3)
          : [];
        if (generated.saved !== false || generated.executed !== false || questions.length < 1) {
          throw new Error("Rexnora returned an incomplete clarification response. No workflow draft was saved or activated.");
        }
        setMessages([...conversation, {
          id: "assistant-clarify-" + Date.now(),
          role: "assistant",
          content: "Before I prepare the draft, I need to confirm a detail that changes how it should work:\n\n" +
            questions.map((question, index) => (index + 1) + ". " + question).join("\n") +
            "\n\nAnswer in your own words. You can also tell Rexnora to choose a sensible default where it is safe to do so.",
        }]);
        setNotice("No workflow draft was created, saved, activated or executed. No Rexnora generation credit was consumed for this clarification turn.");
        return;
      }
      if (generated.saved !== false || generated.executed !== false || !generated.definition || !Array.isArray(generated.definition.nodes) ||
          !Array.isArray(generated.registrySteps) || generated.registrySteps.length === 0) {
        throw new Error("The AI response did not contain a complete registered workflow. Nothing was saved or activated.");
      }
      setDraft(generated);
      setDraftName(suggestedName(prompt));

      const [catalogResult, integrationsResult, googleResult] = await Promise.allSettled([
        fetch("/api/workflows/actions", { cache: "no-store" }),
        fetch("/api/integrations/workspace", { cache: "no-store" }),
        fetch("/api/integrations/google/connections", { cache: "no-store" }),
      ]);
      const catalogPayload = catalogResult.status === "fulfilled" && catalogResult.value.ok ? await readJson(catalogResult.value) : null;
      const integrationsPayload = integrationsResult.status === "fulfilled" && integrationsResult.value.ok ? await readJson(integrationsResult.value) : null;
      const googlePayload = googleResult.status === "fulfilled" && googleResult.value.ok ? await readJson(googleResult.value) : null;
      const requirements = analyzeDraftRequirements({
        registrySteps: generated.registrySteps,
        registryNodes: Array.isArray(catalogPayload?.registryNodes) ? catalogPayload.registryNodes as Array<Record<string, unknown>> : [],
        integrations: Array.isArray(integrationsPayload?.integrations) ? integrationsPayload.integrations as Array<Record<string, unknown>> : [],
        googleConnections: Array.isArray(googlePayload?.connections) ? googlePayload.connections as Array<Record<string, unknown>> : [],
        workspaceConnectionsAvailable: Boolean(integrationsPayload && catalogPayload),
        googleConnectionsAvailable: Boolean(googlePayload && catalogPayload),
      });
      setAnalysis(requirements);
      setMessages([...conversation, {
        id: "assistant-done-" + Date.now(),
        role: "assistant",
        content: "I’ve prepared a workflow draft with " + generated.definition.nodes.length +
          " nodes. Review the outline, missing connections and values below. You can refine the instructions here, or save it and edit each node in the workflow canvas.",
      }]);
      setNotice("Draft generated in memory. It has not been saved, activated or executed.");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Workflow generation failed safely.";
      setError(message);
      setMessages([...conversation, {
        id: "assistant-error-" + Date.now(),
        role: "assistant",
        content: "I couldn’t produce a validated workflow from that description. " + message,
      }]);
    } finally {
      setGenerating(false);
    }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = input.trim();
    if (!content || generating || saving) return;
    const userMessage: Message = { id: "user-" + Date.now(), role: "user", content };
    const nextConversation = [...messages, userMessage];
    const intakeMessages = nextConversation.filter((message) =>
      message.id.startsWith("user-") ||
      message.id.startsWith("assistant-clarify-") ||
      message.id.startsWith("assistant-simplify-"));
    const prompt = intakeMessages.map((message) => {
      const speaker = message.role === "user"
        ? "User"
        : message.id.startsWith("assistant-clarify-")
          ? "Rexnora clarification"
          : "Rexnora simplification guidance";
      return speaker + ": " + JSON.stringify(message.content);
    }).join("\n\n");
    setMessages(nextConversation);
    setInput("");
    setDraft(null);
    setAnalysis(null);
    setNotice("");
    setError("");
    await generateWorkflow(prompt, nextConversation);
  }

  async function persistDraft(): Promise<string | null> {
    if (!draft?.definition || !draft.registrySteps || saving) return null;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const payload = createDraftSavePayload({
        name: draftName,
        description: lastPrompt || explanation,
        definition: draft.definition as unknown as Record<string, unknown>,
        registrySteps: draft.registrySteps as unknown as Array<Record<string, unknown>>,
      });
      const response = await fetch("/api/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await readJson(response);
      const workflow = result.workflow as { id?: string } | undefined;
      if (!response.ok || !workflow?.id || !Number.isSafeInteger(result.version) || Number(result.version) < 1) {
        throw new Error(typeof result.error === "string" ? result.error : "Rexnora did not confirm that the draft and its first version were saved.");
      }
      return workflow.id;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this workflow draft.");
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function saveDraft() {
    const workflowId = await persistDraft();
    if (!workflowId) return;
    setNotice("Draft saved. Opening the editable workflow canvas.");
    router.push("/dashboard/workflows/" + encodeURIComponent(workflowId));
  }

  async function saveDraftAndConnect(item: DraftAnalysis["missingConnections"][number]) {
    const workflowId = await persistDraft();
    if (!workflowId) return;
    const params = new URLSearchParams({ workflowId, node: item.nodeId });
    const googleProduct = GOOGLE_NODE_PRODUCTS[item.nodeId];
    if (googleProduct) params.set("googleProduct", googleProduct);
    else params.set("provider", item.provider);
    router.push("/dashboard/connections?" + params.toString());
  }

  function resetConversation() {
    setMessages([welcomeMessage]);
    setInput("");
    setDraft(null);
    setAnalysis(null);
    setDraftName("New automation");
    setLastPrompt("");
    setError("");
    setNotice("");
  }

  return (
    <main className="app-shell ai-assistant-shell">
      <DashboardSidebar activePage="playbooks" />
      <section className="dashboard-main">
        <header className="dashboard-topbar">
          <div className="breadcrumbs">Workspace <span>/</span><strong>AI builder</strong></div>
          <span className="environment-badge">Draft-only generation</span>
        </header>
        <div className="dashboard-content ai-assistant-content">
          <div className="ai-assistant-intro">
            <div className="assistant-symbol" aria-hidden="true">✳</div>
            <div>
              <div className="playbook-eyebrow">REXNORA · CONVERSATIONAL BUILDER</div>
              <h1>Describe it. Rexnora builds the draft.</h1>
              <p>Explain the outcome you want in everyday language. Rexnora will clarify what matters, map the task to registered integrations, and prepare a workflow you can edit.</p>
              <Link className="conversational-builder-saved-link" href="/dashboard#workflows">Open saved workflows ↗</Link>
            </div>
          </div>

          <div className="conversational-builder-layout">
            <section className="conversational-builder-chat">
              <div className="conversational-builder-chat-heading">
                <div><strong>Automation conversation</strong><small>Describe the work, not the technical steps</small></div>
                <span className="conversational-builder-state"><i /> Nothing is running</span>
              </div>
              <div className="conversational-builder-messages" aria-live="polite" aria-relevant="additions text">
                {messages.map((message) => (
                  <article key={message.id} className={"conversational-builder-message " + (message.role === "user" ? "is-user" : "is-assistant")}>
                    <span className="conversational-builder-message-label">{message.role === "user" ? "YOU" : "REXNORA"}</span>
                    <p>{message.content}</p>
                  </article>
                ))}
                {generating && <div className="conversational-builder-thinking" role="status"><span className="builder-spinner" /> Mapping your workflow against the registered node catalog…</div>}
                <div ref={messagesEndRef} />
              </div>

              {error && <div className="conversational-builder-alert is-error" role="alert">{error}</div>}
              {notice && <div className="conversational-builder-alert" role="status">{notice}</div>}

              <form className="conversational-builder-composer" onSubmit={sendMessage}>
                <label htmlFor="automation-builder-input">Your message</label>
                <textarea id="automation-builder-input" value={input} onChange={(event) => setInput(event.target.value)}
                  placeholder="Example: When a new enquiry comes through my website form, qualify the lead, add it to Zoho CRM and notify our sales team in Slack."
                  rows={4} maxLength={4000} disabled={generating || saving} />
                <div className="conversational-builder-composer-footer">
                  <span>{input.length}/4000 · Enter the goal, trigger, apps and any rules you know.</span>
                  <button type="submit" disabled={!input.trim() || generating || saving}>{generating ? "Building…" : "Send message"} <span aria-hidden="true">→</span></button>
                </div>
              </form>
              <div className="conversational-builder-chat-footer">
                <span>AI-generated workflows are drafts only. No activation, live test or execution is triggered here.</span>
                <button type="button" onClick={resetConversation} disabled={generating || saving}>Start over</button>
              </div>
            </section>

            <aside className="conversational-builder-side">
              <section className="conversational-builder-side-card">
                <span className="conversational-builder-kicker">HOW IT WORKS</span>
                <h2>From request to editable workflow</h2>
                <ol className="conversational-builder-steps">
                  <li><b>01</b><div><strong>Understand</strong><small>Interpret the task and clarify missing decisions.</small></div></li>
                  <li><b>02</b><div><strong>Build</strong><small>Create a validated graph from registered operations.</small></div></li>
                  <li><b>03</b><div><strong>Connect</strong><small>Guide you to the exact app account required.</small></div></li>
                  <li><b>04</b><div><strong>Review</strong><small>Configure values, permissions and a safe test.</small></div></li>
                  <li><b>05</b><div><strong>Approve & run</strong><small>Activate only the exact version you approve.</small></div></li>
                </ol>
              </section>
              <section className="conversational-builder-side-card conversational-builder-monitor">
                <div className="conversational-builder-monitor-heading">
                  <span className="conversational-builder-kicker">WORKFLOW MONITOR</span>
                  <button type="button" onClick={() => setMonitorRefresh((value) => value + 1)} disabled={monitorLoading}>
                    {monitorLoading ? "Checking…" : "Refresh"}
                  </button>
                </div>
                <h2>Recent run health</h2>
                <p>Checks the latest 50 workspace runs on page load, manual refresh, and a 60-second refresh while this page stays open.</p>
                {monitorLoading && <p className="conversational-builder-monitor-state">Checking recent workflow runs…</p>}
                {!monitorLoading && monitorError && <p className="conversational-builder-monitor-error" role="alert">{monitorError}</p>}
                {!monitorLoading && !monitorError && recentFailures.length === 0 && (
                  <p className="conversational-builder-monitor-state">No failed runs found in the latest {monitorRuns.length} records.</p>
                )}
                {!monitorLoading && !monitorError && recentFailures.length > 0 && (
                  <ul className="conversational-builder-monitor-list">
                    {recentFailures.map((run) => (
                      <li key={run.id}>
                        <div><strong>{run.workflowName}</strong><span>Failed · {run.failure?.stepTitle ?? "Step not identified"}</span></div>
                        <p>{run.failure?.summary ?? "The run failed. Open its details to inspect the recorded steps."}</p>
                        <small>{run.failure?.recommendedAction ?? "Review the failed step and its connection and approval state before retrying."}</small>
                        <Link href={"/dashboard/activity/" + encodeURIComponent(run.id)}>View diagnosis ↗</Link>
                      </li>
                    ))}
                  </ul>
                )}
                <Link className="conversational-builder-monitor-history" href="/dashboard/activity">Open full run history ↗</Link>
              </section>
              <section className="conversational-builder-side-card">
                <span className="conversational-builder-kicker">SAFETY BOUNDARY</span>
                <h2>You stay in control</h2>
                <p>Generation never executes. Save the draft, verify its app connections, review permissions and test it in the workflow editor. Only an explicit activation can authorize the existing runtime to execute the approved version.</p>
                <Link href="/dashboard/connections">Manage workspace connections ↗</Link>
              </section>
            </aside>
          </div>

          {draft?.definition && draft.registrySteps && (
            <section className="conversational-builder-review">
              <div className="conversational-builder-review-heading">
                <div><span className="conversational-builder-kicker">GENERATED WORKFLOW</span><h2>Review your draft</h2><p>{explanation}</p></div>
                <span className="conversational-builder-draft-tag">DRAFT · NOT ACTIVE</span>
              </div>
              <div className="conversational-builder-draft-grid">
                <section className="conversational-builder-outline">
                  <div className="conversational-builder-section-title"><strong>Workflow structure</strong><span>{draft.definition.nodes.length} nodes · {(draft.definition.edges || []).length} connections</span></div>
                  <ol>
                    {draft.definition.nodes.map((node, index) => {
                      const step = draft.registrySteps?.find((candidate) => candidate.id === node.id);
                      return (
                        <li key={node.id}>
                          <span className={"conversational-builder-node-icon node-" + node.type}>{node.type === "trigger" ? "↳" : node.type === "condition" ? "◇" : "↗"}</span>
                          <div><small>{node.type.toUpperCase()} {index + 1}{step ? " · " + step.nodeId + "." + step.operationId : ""}</small><strong>{node.title}</strong>{node.description && <p>{node.description}</p>}</div>
                        </li>
                      );
                    })}
                  </ol>
                  <div className="conversational-builder-edges-note">{draft.definition.nodes.filter((node) => node.type === "condition").length} decision points · Conditional routes use explicit true/false edges.</div>
                </section>
                <section className="conversational-builder-checks">
                  <div className="conversational-builder-section-title"><strong>Needs attention</strong><span>Before live use</span></div>
                  {analysis && !analysis.connectionStatusAvailable && <div className="conversational-builder-check-note">Connection status could not be fully verified. Open Connections to confirm provider accounts and tests.</div>}
                  <div className="conversational-builder-check-block">
                    <div className="conversational-builder-check-title"><strong>Missing integrations</strong><span>{analysis?.missingConnections.length ?? "—"}</span></div>
                    {analysis?.missingConnections.length ? <ul className="conversational-builder-missing-list">{analysis.missingConnections.map((item) => (
                      <li key={item.provider}>
                        <span>{item.name}</span>
                        <small>Not connected and verified</small>
                        <button type="button" onClick={() => void saveDraftAndConnect(item)} disabled={saving || generating}>
                          {saving ? "Saving draft…" : "Save draft & connect"}
                        </button>
                      </li>
                    ))}</ul>
                      : <p>{analysis?.connectionStatusAvailable ? "All required connections found and verified." : "Connection requirements will be clearer after provider status is available."}</p>}
                    <Link href="/dashboard/connections">Open Connections ↗</Link>
                  </div>
                  <div className="conversational-builder-check-block">
                    <div className="conversational-builder-check-title"><strong>Values to configure</strong><span>{analysis?.missingVariables.length ?? "—"}</span></div>
                    {analysis?.missingVariables.length ? <ul>{analysis.missingVariables.map((item) => <li key={item.stepId + ":" + item.field}><span>{item.label}</span><small>{item.nodeId}.{item.operationId} · {item.field}{item.required ? " · required" : " · review"}</small></li>)}</ul>
                      : <p>{analysis ? "No empty or placeholder inputs were detected." : "Checking generated inputs…"}</p>}
                  </div>
                </section>
              </div>
              <div className="conversational-builder-save">
                <div>
                  <label htmlFor="generated-workflow-name">Draft name</label>
                  <input id="generated-workflow-name" value={draftName} onChange={(event) => setDraftName(event.target.value)} maxLength={80} />
                  <small>Save it first, then edit node configurations and connections in the workflow canvas.</small>
                </div>
                <button type="button" onClick={() => void saveDraft()} disabled={saving || generating || !draftName.trim()}>
                  {saving ? "Saving draft…" : "Save draft & edit workflow"} <span aria-hidden="true">→</span>
                </button>
              </div>
            </section>
          )}
        </div>
      </section>
    </main>
  );
}
