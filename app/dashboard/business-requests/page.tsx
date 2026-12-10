"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import DashboardSidebar from "../dashboard-sidebar";
import "./business-requests.css";

type Industry = "home_services" | "private_clinic";
type BusinessRequestAuditEvent = {
  actor: "you" | "workspace_member" | "system";
  created_at: string;
  changed_fields: string[];
};
type BusinessRequestExecution = {
  status: "queued" | "running" | "retry_wait" | "waiting" | "succeeded" | "dead_letter" | "cancelled";
  attempts: number;
  max_attempts: number;
  available_at: string;
};
type BusinessRequest = {
  execution_state: BusinessRequestExecution | null;
  id: string;
  industry: Industry;
  request_type: string;
  source: string;
  customer_name: string;
  email: string | null;
  phone: string | null;
  contact_preference: string;
  consent_status: string;
  consent_at: string | null;
  consent_text: string | null;
  requested_service: string;
  urgency: string | null;
  service_area: string | null;
  request_summary: string | null;
  preferred_appointment_at: string | null;
  status: string;
  workflow_run_id: string | null;
  assigned_to: string | null;
  follow_up_at: string | null;
  outcome_code: string | null;
  lifecycle_events: BusinessRequestAuditEvent[];
  created_at: string;
  updated_at: string;
};
type RequestResponse = {
  error?: string;
  requests?: BusinessRequest[];
  total?: number;
  offset?: number;
  limit?: number;
  currentUserId?: string;
  workspace?: { id?: string; name?: string };
};
type WorkspaceWorkflow = { id: string; name: string; description?: string; status: string };
type WorkflowResponse = { error?: string; workflows?: WorkspaceWorkflow[] };
type RequestForm = {
  industry: Industry;
  requestType: string;
  customerName: string;
  email: string;
  phone: string;
  contactPreference: "email" | "phone" | "whatsapp";
  consentStatus: "unknown" | "granted" | "withdrawn";
  consentText: string;
  requestedService: string;
  urgency: "standard" | "urgent" | "emergency";
  serviceArea: string;
  requestSummary: string;
  preferredAppointmentAt: string;
};

const PAGE_SIZE = 50;
const homeServices = [
  { value: "hvac", label: "HVAC" },
  { value: "roofing", label: "Roofing" },
  { value: "plumbing", label: "Plumbing" },
  { value: "solar", label: "Solar" },
];
const clinicServices = [
  { value: "dental", label: "Dental" },
  { value: "medspa", label: "MedSpa" },
  { value: "physiotherapy", label: "Physiotherapy" },
  { value: "general_appointment", label: "General appointment" },
];
const homeRequestTypes = [
  { value: "service_request", label: "Service request" },
  { value: "estimate_request", label: "Estimate request" },
  { value: "inspection_request", label: "Inspection request" },
  { value: "callback_request", label: "Callback request" },
];
const clinicRequestTypes = [
  { value: "appointment_request", label: "Appointment request" },
  { value: "callback_request", label: "Callback request" },
];
const emptyForm: RequestForm = {
  industry: "home_services",
  requestType: "service_request",
  customerName: "",
  email: "",
  phone: "",
  contactPreference: "email",
  consentStatus: "unknown",
  consentText: "",
  requestedService: "hvac",
  urgency: "standard",
  serviceArea: "",
  requestSummary: "",
  preferredAppointmentAt: "",
};

function formatDate(value: string | null) {
  if (!value) return "Not provided";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function formatDateTimeLocal(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function titleCase(value: string) {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function serviceLabel(request: BusinessRequest) {
  const choices = request.industry === "home_services" ? homeServices : clinicServices;
  return choices.find((choice) => choice.value === request.requested_service)?.label ?? titleCase(request.requested_service);
}

function executionStatusLabel(status: BusinessRequestExecution["status"]) {
  switch (status) {
    case "queued": return "Queued";
    case "running": return "Running";
    case "retry_wait": return "Retry scheduled";
    case "waiting": return "Paused / waiting";
    case "succeeded": return "Completed";
    case "dead_letter": return "Stopped after retry limit";
    case "cancelled": return "Cancelled";
  }
}

export default function BusinessRequestsPage() {
  const [requests, setRequests] = useState<BusinessRequest[]>([]);
  const [workspaceName, setWorkspaceName] = useState("Your workspace");
  const [currentUserId, setCurrentUserId] = useState("");
  const [industryFilter, setIndustryFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<RequestForm>(emptyForm);
  const [workflows, setWorkflows] = useState<WorkspaceWorkflow[]>([]);
  const [workflowLoadError, setWorkflowLoadError] = useState("");
  const [selectedWorkflowByRequest, setSelectedWorkflowByRequest] = useState<Record<string, string>>({});
  const [dispatchingRequestId, setDispatchingRequestId] = useState("");
  const [updatingRequestId, setUpdatingRequestId] = useState("");
  const submissionIdRef = useRef<string | null>(null);

  const fetchRequests = useCallback(async (offset: number, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
      if (industryFilter !== "all") params.set("industry", industryFilter);
      if (statusFilter !== "all") params.set("status", statusFilter);
      const response = await fetch("/api/business-requests?" + params.toString(), { cache: "no-store" });
      const result = await response.json() as RequestResponse;
      if (!response.ok) throw new Error(result.error || "Could not load business requests.");
      const next = Array.isArray(result.requests) ? result.requests : [];
      setRequests((current) => append ? [...current, ...next] : next);
      if (typeof result.currentUserId === "string") setCurrentUserId(result.currentUserId);
      setTotal(typeof result.total === "number" ? result.total : next.length);
      if (typeof result.workspace?.name === "string" && result.workspace.name.trim()) {
        setWorkspaceName(result.workspace.name.trim());
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load business requests.");
      if (!append) setRequests([]);
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [industryFilter, statusFilter]);

  useEffect(() => {
    void fetchRequests(0, false);
  }, [fetchRequests]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const response = await fetch("/api/workflows", { cache: "no-store" });
        const result = await response.json() as WorkflowResponse;
        if (!response.ok) throw new Error(result.error || "Could not load saved workflows.");
        if (active) setWorkflows((result.workflows ?? []).filter((workflow) =>
          ["draft", "active"].includes(workflow.status.toLowerCase())
        ));
      } catch (caught) {
        if (active) setWorkflowLoadError(caught instanceof Error ? caught.message : "Could not load saved workflows.");
      }
    })();
    return () => { active = false; };
  }, []);

  const visibleRequests = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return requests;
    return requests.filter((request) => [
      request.customer_name,
      request.email ?? "",
      request.phone ?? "",
      request.requested_service,
      request.service_area ?? "",
      request.request_summary ?? "",
      request.id,
    ].join(" ").toLowerCase().includes(query));
  }, [requests, search]);

  const homeCount = requests.filter((request) => request.industry === "home_services").length;
  const clinicCount = requests.filter((request) => request.industry === "private_clinic").length;
  const pendingCount = requests.filter((request) => request.status === "new" || request.status === "needs_review").length;

  function selectedWorkflowForRequest(requestId: string): WorkspaceWorkflow | undefined {
    const workflowId = selectedWorkflowByRequest[requestId] ?? workflows[0]?.id ?? "";
    return workflows.find((workflow) => workflow.id === workflowId);
  }

  async function dispatchBusinessRequest(request: BusinessRequest, mode: "dry_run" | "live") {
    const workflow = selectedWorkflowForRequest(request.id);
    if (!workflow) {
      setError(workflowLoadError || "Choose a saved draft or active approval-first workflow before testing this request.");
      return;
    }
    if (mode === "live" && workflow.status.toLowerCase() !== "active") {
      setError("Activate this workflow through the reviewed activation flow before queueing live work.");
      return;
    }
    if (mode === "live" && !window.confirm(
      request.industry === "private_clinic"
        ? "Queue this administrative Private Clinic workflow for live execution? It must pause for staff approval. Patient messaging, clinical assessment and appointment booking are not enabled."
        : "Queue this Home Services request for live execution? The workflow must pause at its first human-approval step. After an authorized person approves, later configured actions may run. Customer contact actions also require recorded consent."
    )) return;

    setDispatchingRequestId(request.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/business-requests/" + encodeURIComponent(request.id) + "/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ workflowId: workflow.id, mode }),
      });
      const result = await response.json() as { error?: string; runId?: string; duplicate?: boolean; status?: string };
      if (!response.ok) throw new Error(result.error || "Could not dispatch this business request.");
      setNotice(mode === "dry_run"
        ? "Safe test queued. The saved workflow is simulated; no AI provider or external integration step is called."
        : request.industry === "private_clinic"
          ? "Private Clinic administrative workflow queued. Authorized staff must resolve its approval in the Decision Inbox; no patient-facing action or booking is enabled."
          : "Home Services workflow queued. Review and resolve its approval in the Decision Inbox before downstream actions continue.");
      await fetchRequests(0, false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not dispatch this business request.");
    } finally {
      setDispatchingRequestId("");
    }
  }
  async function updateBusinessRequest(request: BusinessRequest, changes: Record<string, unknown>) {
    if (updatingRequestId) return;
    setUpdatingRequestId(request.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/business-requests/" + encodeURIComponent(request.id), {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(changes),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || "Could not update this business request.");
      setNotice("Request lifecycle updated and recorded in workspace audit history.");
      await fetchRequests(0, false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not update this business request.");
    } finally {
      setUpdatingRequestId("");
    }
  }

  function updateForm<K extends keyof RequestForm>(key: K, value: RequestForm[K]) {
    submissionIdRef.current = null;
    setForm((current) => ({ ...current, [key]: value }));
  }

  function changeIndustry(value: Industry) {
    submissionIdRef.current = null;
    setForm((current) => value === "home_services"
      ? { ...current, industry: value, requestType: "service_request", requestedService: "hvac", preferredAppointmentAt: "" }
      : { ...current, industry: value, requestType: "appointment_request", requestedService: "dental", urgency: "standard", serviceArea: "", requestSummary: "" });
  }

  async function submitRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!form.email.trim() && !form.phone.trim()) {
      setError("Enter at least one contact method.");
      return;
    }
    if (form.contactPreference === "email" && !form.email.trim()) {
      setError("Enter an email address or change the preferred contact method.");
      return;
    }
    if ((form.contactPreference === "phone" || form.contactPreference === "whatsapp") && !form.phone.trim()) {
      setError("Enter a phone number or change the preferred contact method.");
      return;
    }
    if (form.consentStatus === "granted" && !form.consentText.trim()) {
      setError("Enter the exact wording of the customer's consent.");
      return;
    }

    setSaving(true);
    setError("");
    setNotice("");
    if (!submissionIdRef.current) {
      const generatedId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
      submissionIdRef.current = "staff-manual-" + generatedId;
    }
    const payload: Record<string, unknown> = {
      source: "manual",
      sourceEventId: submissionIdRef.current,
      industry: form.industry,
      requestType: form.requestType,
      customerName: form.customerName.trim(),
      contactPreference: form.contactPreference,
      consentStatus: form.consentStatus,
      requestedService: form.requestedService,
      ...(form.email.trim() ? { email: form.email.trim() } : {}),
      ...(form.phone.trim() ? { phone: form.phone.trim() } : {}),
      ...(form.consentStatus !== "unknown" ? { consentAt: new Date().toISOString() } : {}),
      ...(form.consentStatus === "granted" ? { consentText: form.consentText.trim() } : {}),
    };
    if (form.industry === "home_services") {
      payload.urgency = form.urgency;
      if (form.serviceArea.trim()) payload.serviceArea = form.serviceArea.trim();
      if (form.requestSummary.trim()) payload.requestSummary = form.requestSummary.trim();
    } else if (form.requestType === "appointment_request" && form.preferredAppointmentAt) {
      payload.preferredAppointmentAt = new Date(form.preferredAppointmentAt).toISOString();
    }

    try {
      const response = await fetch("/api/business-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json() as { error?: string; duplicate?: boolean; issues?: Array<{ path?: string; message?: string }> };
      if (!response.ok) {
        const details = Array.isArray(result.issues) ? result.issues.map((issue) => [issue.path, issue.message].filter(Boolean).join(": ")).filter(Boolean).join(" · ") : "";
        throw new Error(details || result.error || "Could not save this request.");
      }
      setNotice(result.duplicate ? "This request was already recorded; the existing record was kept." : "Business request recorded.");
      submissionIdRef.current = null;
      setForm(emptyForm);
      setShowForm(false);
      await fetchRequests(0, false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save this request.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="app-shell business-requests-app">
      <DashboardSidebar activePage="business-requests" workspaceName={workspaceName} />
      <section className="dashboard-main">
        <header className="dashboard-topbar">
          <div className="breadcrumbs"><Link href="/dashboard">Workspace</Link><span>›</span><strong>Business requests</strong></div>
          <div className="topbar-right"><span className="environment-badge"><i /> Workspace scoped</span></div>
        </header>
        <div className="business-requests-shell">
          <header className="business-requests-header">
            <div>
              <div className="business-requests-eyebrow">SHARED OPERATIONS INTAKE</div>
              <h1>Business requests<span>.</span></h1>
              <p>One workspace inbox for service enquiries and clinic appointment requests. Recording a request does not approve work, confirm a booking or contact the customer.</p>
            </div>
            <button type="button" className="br-primary-button" onClick={() => { setShowForm((value) => !value); setError(""); setNotice(""); }}>
              {showForm ? "Close form" : "+ Add request"}
            </button>
          </header>

          <section className="br-stats" aria-label="Request summary">
            <article><span>Loaded requests</span><strong>{requests.length}</strong><small>of {total} matching records</small></article>
            <article><span>Home Services</span><strong>{homeCount}</strong><small>Current loaded page</small></article>
            <article><span>Private Clinics</span><strong>{clinicCount}</strong><small>Current loaded page</small></article>
            <article><span>Needs review</span><strong>{pendingCount}</strong><small>New or awaiting review</small></article>
          </section>

          {error && <div className="br-alert br-alert-error" role="alert"><strong>Request operation failed</strong><span>{error}</span></div>}
          {notice && <div className="br-alert br-alert-success" role="status">{notice}</div>}

          {showForm && (
            <section className="br-form-panel" aria-labelledby="br-form-title">
              <div className="br-panel-heading"><div><span>STAFF-ENTERED INTAKE</span><h2 id="br-form-title">Add a business request</h2><p>Only collect the details needed to route and follow up on this request.</p></div></div>
              <form onSubmit={submitRequest}>
                <div className="br-form-grid">
                  <label>Industry
                    <select value={form.industry} onChange={(event) => changeIndustry(event.target.value as Industry)}>
                      <option value="home_services">Home Services & Trades</option>
                      <option value="private_clinic">Private Clinic & Aesthetics</option>
                    </select>
                  </label>
                  <label>Request type
                    <select value={form.requestType} onChange={(event) => updateForm("requestType", event.target.value)}>
                      {(form.industry === "home_services" ? homeRequestTypes : clinicRequestTypes).map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                    </select>
                  </label>
                  <label>Customer name
                    <input value={form.customerName} onChange={(event) => updateForm("customerName", event.target.value)} maxLength={160} required autoComplete="name" />
                  </label>
                  <label>Requested service
                    <select value={form.requestedService} onChange={(event) => updateForm("requestedService", event.target.value)}>
                      {(form.industry === "home_services" ? homeServices : clinicServices).map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                    </select>
                  </label>
                  <label>Email address
                    <input type="email" value={form.email} onChange={(event) => updateForm("email", event.target.value)} maxLength={254} autoComplete="email" required={form.contactPreference === "email"} />
                  </label>
                  <label>Phone number
                    <input type="tel" value={form.phone} onChange={(event) => updateForm("phone", event.target.value)} maxLength={40} autoComplete="tel" required={form.contactPreference !== "email"} />
                  </label>
                  <label>Preferred contact channel
                    <select value={form.contactPreference} onChange={(event) => updateForm("contactPreference", event.target.value as RequestForm["contactPreference"])}>
                      <option value="email">Email</option><option value="phone">Phone</option><option value="whatsapp">WhatsApp</option>
                    </select>
                  </label>
                  <label>Consent status
                    <select value={form.consentStatus} onChange={(event) => updateForm("consentStatus", event.target.value as RequestForm["consentStatus"])}>
                      <option value="unknown">Unknown / not recorded</option><option value="granted">Granted</option><option value="withdrawn">Withdrawn</option>
                    </select>
                  </label>

                  {form.consentStatus === "granted" && <label className="br-full-width">Exact consent wording recorded
                    <textarea value={form.consentText} onChange={(event) => updateForm("consentText", event.target.value)} rows={2} maxLength={500} required placeholder="Enter the words the customer explicitly agreed to." />
                    <small>Do not mark consent granted unless the customer explicitly agreed to the selected contact channel.</small>
                  </label>}

                  {form.industry === "home_services" && <>
                    <label>Reported urgency
                      <select value={form.urgency} onChange={(event) => updateForm("urgency", event.target.value as RequestForm["urgency"])}>
                        <option value="standard">Standard</option><option value="urgent">Urgent</option><option value="emergency">Emergency — staff assessment required</option>
                      </select>
                    </label>
                    <label>Service area
                      <input value={form.serviceArea} onChange={(event) => updateForm("serviceArea", event.target.value)} maxLength={200} placeholder="Area, town or service zone" />
                    </label>
                    <label className="br-full-width">Job summary (non-sensitive)
                      <textarea value={form.requestSummary} onChange={(event) => updateForm("requestSummary", event.target.value)} rows={3} maxLength={1000} placeholder="Brief description of the requested trade service." />
                    </label>
                  </>}

                  {form.industry === "private_clinic" && form.requestType === "appointment_request" && <label>Preferred appointment time (request only)
                    <input type="datetime-local" value={form.preferredAppointmentAt} onChange={(event) => updateForm("preferredAppointmentAt", event.target.value)} />
                    <small>This is a preference, not an available slot or confirmed booking.</small>
                  </label>}
                </div>
                {form.industry === "private_clinic" && <p className="br-privacy-note">Administrative intake only. Do not enter symptoms, diagnoses, medication, treatment notes or other clinical details.</p>}
                {form.industry === "home_services" && form.urgency === "emergency" && <p className="br-warning-note">Emergency is a customer-reported flag only. A qualified staff member must assess it; Rexnora does not perform emergency triage.</p>}
                <div className="br-form-actions"><span>Saving records the request only. No message or booking is triggered.</span><button type="submit" className="br-primary-button" disabled={saving}>{saving ? "Saving…" : "Save request"}</button></div>
              </form>
            </section>
          )}

          <section className="br-list-panel">
            <div className="br-list-heading"><div><h2>Request inbox</h2><p>Workspace-scoped records from both operating areas.</p></div><button type="button" className="br-secondary-button" onClick={() => void fetchRequests(0, false)} disabled={loading}>Refresh ↻</button></div>
            <div className="br-filters">
              <label>Industry
                <select value={industryFilter} onChange={(event) => setIndustryFilter(event.target.value)}>
                  <option value="all">All industries</option><option value="home_services">Home Services</option><option value="private_clinic">Private Clinics</option>
                </select>
              </label>
              <label>Status
                <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
                  <option value="all">All statuses</option>
                  <option value="new">New</option><option value="needs_review">Needs review</option><option value="approved">Approved</option>
                  <option value="scheduled">Scheduled</option><option value="in_progress">In progress</option><option value="completed">Completed</option>
                  <option value="cancelled">Cancelled</option><option value="closed">Closed</option>
                </select>
              </label>
              <label className="br-search">Search loaded requests
                <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, service, contact or ID" />
              </label>
            </div>

            {loading && requests.length === 0 && <div className="br-empty">Loading workspace requests…</div>}
            {!loading && error && requests.length === 0 && <div className="br-empty">Check your access or refresh the request inbox.</div>}
            {!loading && !error && visibleRequests.length === 0 && <div className="br-empty"><strong>No matching requests</strong><span>{requests.length ? "Try another search or filter." : "Add a staff-entered request to begin using the shared inbox."}</span></div>}

            <div className="br-request-list">
              {visibleRequests.map((request) => (
                <article className="br-request-card" key={request.id}>
                  <div className="br-request-top">
                    <div><span className={"br-industry-tag " + request.industry}>{request.industry === "home_services" ? "HOME SERVICES" : "PRIVATE CLINIC"}</span><span className="br-request-id">{request.id.slice(0, 8)}</span></div>
                    <span className={"br-status " + request.status}>{titleCase(request.status)}</span>
                  </div>
                  <div className="br-request-main">
                    <div><h3>{request.customer_name}</h3><p>{serviceLabel(request)} · {titleCase(request.request_type)}</p></div>
                    <time>{formatDate(request.created_at)}</time>
                  </div>
                  <div className="br-request-meta">
                    {request.email && <span>{request.email}</span>}
                    {request.phone && <span>{request.phone}</span>}
                    <span>Preferred: {titleCase(request.contact_preference)}</span>
                    <span>Consent: {titleCase(request.consent_status)}{request.consent_at ? " · " + formatDate(request.consent_at) : ""}</span>
                    {request.consent_text && <span className="br-consent-wording">Recorded consent: “{request.consent_text}”</span>}
                    {request.industry === "home_services" && <span className={request.urgency === "emergency" ? "br-urgency-reported-emergency" : ""}>Customer-reported urgency: {titleCase(request.urgency ?? "standard")}</span>}
                    {request.industry === "home_services" && request.service_area && <span>Service area: {request.service_area}</span>}
                    {request.industry === "private_clinic" && request.preferred_appointment_at && <span>Requested time: {formatDate(request.preferred_appointment_at)}</span>}
                  </div>
                  {request.industry === "home_services" && request.request_summary && <p className="br-request-summary">{request.request_summary}</p>}
                  <section className="br-lifecycle-panel" aria-label="Request owner, follow-up and outcome">
                    <div className="br-lifecycle-heading"><strong>Request handling</strong><span>{updatingRequestId === request.id ? "Saving…" : "Operator recorded"}</span></div>
                    <div className="br-lifecycle-grid">
                      <div className="br-owner-control">
                        <span>Owner</span>
                        <strong>{request.assigned_to === currentUserId ? "Assigned to you" : request.assigned_to ? "Assigned to a workspace member" : "Unassigned"}</strong>
                        <button type="button" onClick={() => void updateBusinessRequest(request, { assignedTo: request.assigned_to === currentUserId ? null : currentUserId })} disabled={!currentUserId || updatingRequestId === request.id}>
                          {request.assigned_to === currentUserId ? "Unassign me" : "Assign to me"}
                        </button>
                      </div>
                      <label>Status
                        <select value={request.status} onChange={(event) => void updateBusinessRequest(request, { status: event.target.value })} disabled={updatingRequestId === request.id}>
                          <option value="new">New</option>
                          <option value="needs_review">Needs review</option>
                          <option value="approved">Approved</option>
                          {request.industry === "home_services" && <option value="scheduled">Scheduled</option>}
                          <option value="in_progress">In progress</option>
                          <option value="completed">Completed</option>
                          <option value="cancelled">Cancelled</option>
                          <option value="closed">Closed</option>
                        </select>
                      </label>
                      <label>Follow-up time
                        <input type="datetime-local" value={formatDateTimeLocal(request.follow_up_at)} onChange={(event) => void updateBusinessRequest(request, { followUpAt: event.target.value ? new Date(event.target.value).toISOString() : null })} disabled={updatingRequestId === request.id} />
                      </label>
                      <label>Outcome
                        <select value={request.outcome_code ?? ""} onChange={(event) => void updateBusinessRequest(request, { outcomeCode: event.target.value || null })} disabled={updatingRequestId === request.id}>
                          <option value="">Not recorded</option>
                          {request.industry === "home_services" ? <>
                            <option value="callback_scheduled">Callback scheduled</option>
                            <option value="estimate_requested">Estimate requested</option>
                            <option value="inspection_requested">Inspection requested</option>
                            <option value="service_scheduled">Service scheduled</option>
                            <option value="service_completed">Service completed</option>
                            <option value="not_proceeded">Did not proceed</option>
                            <option value="unreachable">Unable to reach</option>
                            <option value="declined">Declined</option>
                            <option value="cancelled">Cancelled</option>
                          </> : <>
                            <option value="appointment_request_received">Appointment request received</option>
                            <option value="staff_follow_up_required">Staff follow-up required</option>
                            <option value="not_proceeded">Did not proceed</option>
                            <option value="unreachable">Unable to reach</option>
                            <option value="declined">Declined</option>
                            <option value="cancelled">Cancelled</option>
                          </>}
                        </select>
                      </label>
                    </div>
                    <small>{request.industry === "private_clinic" ? "Administrative tracking only. Scheduling, patient messaging and clinical decisions are not enabled." : "Recording a follow-up or outcome does not automatically contact the customer or confirm technician availability."}</small>
                  </section>
                  {request.lifecycle_events.length > 0 && (
                    <section className="br-request-timeline" aria-label="Recent request audit history">
                      <strong>Recent updates</strong>
                      {request.lifecycle_events.map((event, index) => (
                        <div key={request.id + "-audit-" + index}>
                          <span>{formatDate(event.created_at)}</span>
                          <span>{event.actor === "you" ? "Updated by you" : event.actor === "workspace_member" ? "Updated by a workspace member" : "System update"}</span>
                          <small>{event.changed_fields.map(titleCase).join(" · ") || "Request updated"}</small>
                        </div>
                      ))}
                    </section>
                  )}
                  {request.workflow_run_id && <small className="br-linked-run">
                    Latest workflow run: {request.execution_state
                      ? executionStatusLabel(request.execution_state.status) + " · attempt " + request.execution_state.attempts + "/" + request.execution_state.max_attempts
                      : request.workflow_run_id.slice(0, 8)}
                    {request.execution_state && ["retry_wait", "waiting"].includes(request.execution_state.status)
                      ? " · Next attempt or resume: " + formatDate(request.execution_state.available_at)
                      : ""}
                    {" · "}<Link href={"/dashboard/activity/" + encodeURIComponent(request.workflow_run_id)}>View run details</Link>
                  </small>}
                  {(request.industry === "home_services" || request.industry === "private_clinic") && (request.status === "new" || request.status === "needs_review") && (
                    <div className="br-workflow-controls">
                      <label>Workflow to test
                        <select
                          value={selectedWorkflowByRequest[request.id] ?? workflows[0]?.id ?? ""}
                          onChange={(event) => setSelectedWorkflowByRequest((current) => ({ ...current, [request.id]: event.target.value }))}
                          disabled={dispatchingRequestId === request.id || workflows.length === 0}
                        >
                          <option value="">{workflows.length ? "Choose a saved workflow" : "No saved workflows available"}</option>
                          {workflows.map((workflow) => (
                            <option key={workflow.id} value={workflow.id}>
                              {workflow.name} ({workflow.status})
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="br-workflow-buttons">
                        <button
                          type="button"
                          className="br-test-button"
                          onClick={() => void dispatchBusinessRequest(request, "dry_run")}
                          disabled={dispatchingRequestId === request.id || workflows.length === 0}
                        >{dispatchingRequestId === request.id ? "Queueing…" : "Test safely"}</button>
                        <button
                          type="button"
                          className="br-live-button"
                          onClick={() => void dispatchBusinessRequest(request, "live")}
                          disabled={dispatchingRequestId === request.id || selectedWorkflowForRequest(request.id)?.status.toLowerCase() !== "active"}
                        >{selectedWorkflowForRequest(request.id)?.status.toLowerCase() === "active"
                          ? request.industry === "private_clinic" ? "Queue staff approval" : "Queue live approval"
                          : "Activate before live use"}</button>
                      </div>
                      <small className="br-workflow-note">
                        {request.industry === "private_clinic"
                          ? "Clinic runs are restricted to administrative qualification and internal staff notification after approval. No patient contact, clinical assessment or booking confirmation is enabled."
                          : "Home Services live runs pause at human approval. Customer contact is not part of the first pilot; later contact actions require explicit consent and the recorded channel."}
                      </small>
                      {workflowLoadError && workflows.length === 0 && <small className="br-workflow-error">{workflowLoadError}</small>}
                    </div>
                  )}
                </article>
              ))}
            </div>
            {requests.length < total && <div className="br-load-more"><button type="button" className="br-secondary-button" onClick={() => void fetchRequests(requests.length, true)} disabled={loadingMore}>{loadingMore ? "Loading…" : "Load more requests"}</button></div>}
            <p className="br-footnote">Home Services and Private Clinic requests use the same approval-first workflow engine. The clinic pilot is limited to a privacy-minimized administrative summary and internal staff notification: it does not contact patients, perform clinical assessment or confirm appointments. Home Services also requires staff review before downstream work and does not promise quotes, bookings or technician availability.</p>
          </section>
        </div>
      </section>
    </main>
  );
}
