"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import DashboardSidebar from "../dashboard-sidebar";
import "./decisions.css";

type DecisionStatus = "pending" | "approved" | "rejected" | "expired" | "invalidated";
type BusinessRequestContext = {
  id: string;
  industry: "home_services" | "private_clinic";
  request_type: string;
  requested_service: string;
  urgency: string | null;
  service_area: string | null;
  preferred_appointment_at: string | null;
};
type Decision = {
  id: string;
  workflow_id: string;
  run_id: string;
  job_id: string;
  workflow_version: number;
  step_id: string;
  title: string;
  description: string | null;
  status: DecisionStatus;
  requested_at: string;
  expires_at: string;
  decided_at: string | null;
  decision_note: string | null;
  workflow_name: string | null;
  business_request: BusinessRequestContext | null;
};
type InboxResponse = {
  error?: string;
  decisions?: Decision[];
  canResolve?: boolean;
  workspace?: { id?: string; name?: string };
};

function formatDate(value: string | null) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function titleCase(value: string) {
  return value.replaceAll("_", " ").replace(/\\b\\w/g, (letter) => letter.toUpperCase());
}

function timeRemaining(value: string) {
  const remaining = Date.parse(value) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return "Expired — awaiting worker reconciliation";
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) return "Expires in " + minutes + " minute" + (minutes === 1 ? "" : "s");
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return "Expires in " + hours + " hour" + (hours === 1 ? "" : "s");
  return "Expires " + formatDate(value);
}

export default function DecisionInboxPage() {
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [workspaceName, setWorkspaceName] = useState("Your workspace");
  const [canResolve, setCanResolve] = useState(false);
  const [statusFilter, setStatusFilter] = useState("pending");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/workflow-decisions?status=" + encodeURIComponent(statusFilter) + "&limit=100", { cache: "no-store" });
      const result = await response.json() as InboxResponse;
      if (!response.ok) throw new Error(result.error || "Could not load workflow decisions.");
      const rows = Array.isArray(result.decisions) ? result.decisions : [];
      setDecisions(rows);
      setCanResolve(result.canResolve === true);
      if (typeof result.workspace?.name === "string" && result.workspace.name.trim()) setWorkspaceName(result.workspace.name.trim());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load workflow decisions.");
      setDecisions([]);
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => { void load(); }, [load]);

  const pendingCount = useMemo(() => decisions.filter((item) => item.status === "pending").length, [decisions]);

  async function resolve(decision: Decision, outcome: "approved" | "rejected") {
    if (!canResolve || decision.status !== "pending" || busyId) return;
    const message = outcome === "approved"
      ? "Approve this workflow step? The same workflow run will resume, and its next configured actions may execute."
      : "Reject this workflow step? The workflow run will fail and all later steps will be skipped.";
    if (!window.confirm(message)) return;

    setBusyId(decision.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/workflow-decisions/" + encodeURIComponent(decision.id), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          decision: outcome,
          ...(notes[decision.id]?.trim() ? { note: notes[decision.id].trim() } : {}),
        }),
      });
      const result = await response.json() as { error?: string; status?: string; success?: boolean };
      if (!response.ok) throw new Error(result.error || "Could not resolve this decision.");
      setNotice(outcome === "approved"
        ? "Approval recorded. The existing workflow job has been made available to resume."
        : "Rejection recorded. The workflow will stop before later actions.");
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not resolve this decision.");
      await load();
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="app-shell decisions-app">
      <DashboardSidebar activePage="decisions" workspaceName={workspaceName} />
      <section className="dashboard-main">
        <header className="dashboard-topbar">
          <div className="breadcrumbs"><Link href="/dashboard">Workspace</Link><span>›</span><strong>Decision inbox</strong></div>
          <div className="topbar-right"><span className="environment-badge"><i /> Workspace scoped</span></div>
        </header>
        <main className="decisions-shell">
          <header className="decisions-header">
            <div>
              <div className="decisions-eyebrow">HUMAN-IN-THE-LOOP CONTROL</div>
              <h1>Decision inbox<span>.</span></h1>
              <p>Review workflow steps that are waiting for an authorized person. A decision resumes or stops the same durable workflow run; it does not create another execution queue.</p>
            </div>
            <button className="decision-secondary-button" type="button" onClick={() => void load()} disabled={loading}>↻ Refresh</button>
          </header>

          <section className="decision-safety-panel">
            <strong>Review before approving</strong>
            <p>Approval resumes the workflow from its saved checkpoint. Any subsequent configured actions may run. Check the business context and customer-consent requirements before approving. Clinic workflows must remain administrative and must not make clinical decisions.</p>
          </section>

          {error && <div className="decision-alert decision-alert-error" role="alert">{error}</div>}
          {notice && <div className="decision-alert decision-alert-success" role="status">{notice}</div>}

          <section className="decision-list-panel">
            <div className="decision-list-heading">
              <div><h2>Workflow decisions</h2><p>{statusFilter === "pending" ? "Waiting for an authorized workspace decision." : "Recent decisions in this workspace."}</p></div>
              <label>Status
                <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
                  <option value="pending">Pending</option><option value="all">All</option>
                  <option value="approved">Approved</option><option value="rejected">Rejected</option>
                  <option value="expired">Expired</option><option value="invalidated">Invalidated</option>
                </select>
              </label>
            </div>

            {!loading && !error && statusFilter === "pending" && !canResolve && <div className="decision-permission-note">You can view this inbox, but your workspace role does not have operations.manage permission. Ask an authorized operator to resolve pending decisions.</div>}
            {loading && decisions.length === 0 && <div className="decision-empty">Loading workflow decisions…</div>}
            {!loading && !error && decisions.length === 0 && <div className="decision-empty"><strong>No decisions found</strong><span>{statusFilter === "pending" ? "No workflow steps are currently waiting for approval." : "No decisions match this status."}</span></div>}

            <div className="decision-cards">
              {decisions.map((decision) => {
                const isPending = decision.status === "pending";
                const expiredByClock = Date.parse(decision.expires_at) <= Date.now();
                return (
                  <article className="decision-card" key={decision.id}>
                    <div className="decision-card-top">
                      <span className="decision-tag">WORKFLOW STEP · v{decision.workflow_version}</span>
                      <span className={"decision-status " + decision.status}>{decision.status}</span>
                    </div>
                    <div className="decision-card-title"><h3>{decision.title}</h3><small>{decision.step_id}</small></div>
                    {decision.description && <p className="decision-description">{decision.description}</p>}
                    {decision.business_request && (
                      <section className="decision-business-context" aria-label="Linked business request context">
                        <div className="decision-business-context-header">
                          <span>{decision.business_request.industry === "private_clinic" ? "PRIVATE CLINIC · ADMINISTRATIVE REQUEST" : "HOME SERVICES REQUEST"}</span>
                          <code>#{decision.business_request.id.slice(0, 8)}</code>
                        </div>
                        <strong>{titleCase(decision.business_request.requested_service)} · {titleCase(decision.business_request.request_type)}</strong>
                        {decision.business_request.industry === "home_services" && decision.business_request.urgency && (
                          <span>Customer-reported urgency: {titleCase(decision.business_request.urgency)}. This is not a safety assessment.</span>
                        )}
                        {decision.business_request.industry === "home_services" && decision.business_request.service_area && (
                          <span>Service area: {decision.business_request.service_area}</span>
                        )}
                        {decision.business_request.industry === "private_clinic" && decision.business_request.preferred_appointment_at && (
                          <span>Preferred time requested: {formatDate(decision.business_request.preferred_appointment_at)}. This is not an available slot or a confirmed booking.</span>
                        )}
                        <Link href="/dashboard/business-requests">Open business request inbox</Link>
                      </section>
                    )}
                    <div className="decision-context-grid">
                      <div><span>Workflow</span><span>{decision.workflow_name || decision.workflow_id.slice(0, 8)}</span></div>
                      <div><span>Run</span><code>{decision.run_id.slice(0, 8)}</code></div>
                      <div><span>Requested</span><span>{formatDate(decision.requested_at)}</span></div>
                      <div><span>Deadline</span><span>{formatDate(decision.expires_at)}</span></div>
                    </div>
                    {isPending && <p className={expiredByClock ? "decision-expiry decision-expired" : "decision-expiry"}>{timeRemaining(decision.expires_at)}</p>}
                    {!isPending && <div className="decision-resolution">{decision.status} · {formatDate(decision.decided_at)}{decision.decision_note ? " · " + decision.decision_note : ""}</div>}
                    {isPending && canResolve && (
                      <div className="decision-controls">
                        <label>Decision note (optional)
                          <textarea rows={2} maxLength={500} value={notes[decision.id] ?? ""} onChange={(event) => setNotes((current) => ({ ...current, [decision.id]: event.target.value }))} placeholder="Administrative reason or context (avoid clinical details)." />
                        </label>
                        <div>
                          <button type="button" className="decision-reject-button" onClick={() => void resolve(decision, "rejected")} disabled={Boolean(busyId) || expiredByClock}>{busyId === decision.id ? "Recording…" : "Reject"}</button>
                          <button type="button" className="decision-approve-button" onClick={() => void resolve(decision, "approved")} disabled={Boolean(busyId) || expiredByClock}>{busyId === decision.id ? "Recording…" : "Approve and resume"}</button>
                        </div>
                        {expiredByClock && <small>The expiry worker must reconcile this request; refresh after the worker cycle.</small>}
                      </div>
                    )}
                    {isPending && !canResolve && <small className="decision-readonly">Read-only for your current role.</small>}
                  </article>
                );
              })}
            </div>
            <p className="decision-footnote">Only workspace members with operations.manage may resolve decisions. Every request and resolution is written to the existing workspace audit history. Pending decisions expire through the existing worker cycle.</p>
          </section>
          <span className="decision-count" aria-live="polite">{pendingCount} pending decision{pendingCount === 1 ? "" : "s"} in the current result set</span>
        </main>
      </section>
    </div>
  );
}
