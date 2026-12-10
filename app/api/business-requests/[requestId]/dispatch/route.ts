import { createHash } from "node:crypto";
import { after, NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";
import { durableLiveRetryAttempts, runDurableWorker, validateDurableLiveSteps } from "@/lib/workflows/durable-worker";
import { validateRegisteredSteps } from "@/nodes/validate-steps";
import type { RegisteredWorkflowStep } from "@/nodes/workflow-runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const responseHeaders = { "Cache-Control": "private, no-store, max-age=0" };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

type Context = { params: Promise<{ requestId: string }> };

function privateJson(body: unknown, init?: ResponseInit) {
  return NextResponse.json(body, { ...init, headers: { ...responseHeaders, ...(init?.headers ?? {}) } });
}

function deterministicIdempotencyKey(workspaceId: string, requestId: string, workflowId: string, version: number, mode: string) {
  const hex = createHash("sha256")
    .update(["rexnora-business-request", workspaceId, requestId, workflowId, String(version), mode].join(":"))
    .digest("hex")
    .slice(0, 32);
  return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-4" + hex.slice(13, 16) + "-a" + hex.slice(17, 20) + "-" + hex.slice(20, 32);
}

type CustomerContactChannel = "email" | "phone" | "whatsapp" | "unsupported";

function channelForStep(step: RegisteredWorkflowStep): CustomerContactChannel | null {
  if (step.kind !== "action") return null;
  if (step.nodeId === "email" && step.operationId === "send_email") return "email";
  if (["sendgrid", "mailgun", "postmark"].includes(step.nodeId) && step.operationId === "execute") return "email";
  if (step.nodeId === "twilio" && step.operationId === "send_sms") return "phone";
  // A WhatsApp template is the supported business-initiated contact path.
  // Plain text send depends on an active customer-service window we cannot verify.
  if (step.nodeId === "whatsapp_business" && step.operationId === "send_template") return "whatsapp";
  if (step.nodeId === "whatsapp_business" && step.operationId === "execute") return "unsupported";

  // These operations can contact a requester, publish customer data, create
  // externally notified bookings/tickets, or send to arbitrary destinations.
  // The intake contract cannot safely authorize them for this first pilot.
  if ([
    "telegram", "discord", "microsoft_teams", "zendesk", "freshdesk",
    "twilio_voice", "x_twitter", "linkedin", "facebook_pages", "instagram",
    "tiktok", "mailchimp", "cal_com",
  ].includes(step.nodeId) && step.operationId === "execute") return "unsupported";
  if (step.nodeId === "google_calendar" && step.operationId === "create_event") return "unsupported";
  if (step.nodeId === "http_request" && step.operationId === "request") return "unsupported";
  return null;
}

function targetsSavedCustomerContact(step: RegisteredWorkflowStep, channel: "email" | "phone" | "whatsapp") {
  const input = isRecord(step.input) ? step.input : {};
  const field = channel === "email" ? "email" : "phone";
  return input.to === "{{manual.payload.businessRequest." + field + "}}";
}

function isApprovalFirstWorkflow(steps: RegisteredWorkflowStep[]) {
  return steps.length >= 3
    && steps[0].kind === "trigger"
    && steps[0].nodeId === "manual"
    && steps[0].operationId === "start"
    && steps[1].kind === "action"
    && steps[1].nodeId === "approval"
    && steps[1].operationId === "request"
    && !steps[1].loop
    && steps.filter((step) => step.kind === "trigger").length === 1
    && steps.filter((step) => step.nodeId === "approval" && step.operationId === "request").length === 1;
}

const HOME_SERVICES_LIVE_PILOT_STEPS = [
  ["trigger", "manual", "start"],
  ["action", "approval", "request"],
  ["action", "ai", "generate_text"],
  ["action", "slack", "send_message"],
] as const;

function referencesCustomerIdentity(value: unknown): boolean {
  if (typeof value === "string") {
    return /\{\{\s*manual\.payload\.businessRequest\.(customerName|email|phone|consentText)\s*\}\}/i.test(value);
  }
  if (Array.isArray(value)) return value.some(referencesCustomerIdentity);
  if (isRecord(value)) return Object.values(value).some(referencesCustomerIdentity);
  return false;
}

function isHomeServicesLivePilotWorkflow(steps: RegisteredWorkflowStep[]) {
  return steps.length === HOME_SERVICES_LIVE_PILOT_STEPS.length
    && steps.every((step, index) => {
      const [kind, nodeId, operationId] = HOME_SERVICES_LIVE_PILOT_STEPS[index];
      return step.kind === kind && step.nodeId === nodeId && step.operationId === operationId && !step.loop;
    })
    && steps.every((step) => !referencesCustomerIdentity(step.input));
}

function referencesPrivateClinicSensitiveData(value: unknown): boolean {
  const allowedFields = new Set(["requestType", "requestedService", "preferredAppointmentAt"]);
  if (typeof value === "string") {
    const references = value.matchAll(/\{\{\s*manual\.payload\.businessRequest\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gi);
    for (const reference of references) {
      if (!allowedFields.has(reference[1])) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some(referencesPrivateClinicSensitiveData);
  if (isRecord(value)) return Object.values(value).some(referencesPrivateClinicSensitiveData);
  return false;
}

function isPrivateClinicPilotWorkflow(steps: RegisteredWorkflowStep[]) {
  const qualificationInput = steps[2] && isRecord(steps[2].input) ? steps[2].input : {};
  const notificationInput = steps[3] && isRecord(steps[3].input) ? steps[3].input : {};
  const system = typeof qualificationInput.system === "string" ? qualificationInput.system.toLowerCase() : "";
  const prompt = typeof qualificationInput.prompt === "string" ? qualificationInput.prompt : "";
  const message = typeof notificationInput.message === "string" ? notificationInput.message : "";
  return steps.length === HOME_SERVICES_LIVE_PILOT_STEPS.length
    && steps.every((step, index) => {
      const [kind, nodeId, operationId] = HOME_SERVICES_LIVE_PILOT_STEPS[index];
      return step.kind === kind && step.nodeId === nodeId && step.operationId === operationId && !step.loop;
    })
    && steps.every((step) => !referencesPrivateClinicSensitiveData(step.input))
    && system.includes("private clinic operations team")
    && system.includes("administrative routing only")
    && system.includes("do not diagnose")
    && system.includes("do not prescribe")
    && system.includes("do not triage")
    && system.includes("do not prescribe")
    && system.includes("do not triage")
    && prompt.includes("{{manual.payload.businessRequest.requestType}}")
    && prompt.includes("{{manual.payload.businessRequest.requestedService}}")
    && prompt.includes("{{manual.payload.businessRequest.preferredAppointmentAt}}")
    && message.toLowerCase().includes("clinic request for staff review")
    && message.includes("{{qualify.text}}")
    && message.includes("No appointment has been booked or confirmed.");
}

export async function POST(request: NextRequest, context: Context) {
  try {
    const { requestId } = await context.params;
    if (!uuidPattern.test(requestId)) return privateJson({ error: "Invalid business request ID." }, { status: 400 });

    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 4096) return privateJson({ error: "Dispatch input exceeds 4 KiB." }, { status: 413 });

    let body: unknown;
    try { body = JSON.parse(raw); } catch {
      return privateJson({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    if (!isRecord(body) || Object.keys(body).some((key) => !["workflowId", "mode"].includes(key))) {
      return privateJson({ error: "Provide only a workflow ID and execution mode." }, { status: 400 });
    }
    if (typeof body.workflowId !== "string" || !uuidPattern.test(body.workflowId)) {
      return privateJson({ error: "Choose a valid workflow." }, { status: 400 });
    }
    const mode = body.mode === undefined ? "dry_run" : body.mode;
    if (mode !== "dry_run" && mode !== "live") {
      return privateJson({ error: "Mode must be dry_run or live." }, { status: 400 });
    }
    if (mode === "live" && process.env.AIVANTA_LIVE_EXECUTION_ENABLED !== "true") {
      return privateJson({ error: "Live execution is disabled by the server." }, { status: 503 });
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return privateJson({ error: "Authentication required." }, { status: 401 });

    const workspace = await getOrCreateDefaultWorkspace(supabase);
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.manage"))) {
      return privateJson({ error: "Workspace operations.manage permission required." }, { status: 403 });
    }
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "workflows.execute"))) {
      return privateJson({ error: "Workspace workflows.execute permission required." }, { status: 403 });
    }

    // The privileged client is created only after both workspace permissions pass.
    const db = createAdminClient();
    const { data: businessRequest, error: requestError } = await db.from("workspace_business_requests")
      .select("id,workspace_id,industry,request_type,status,customer_name,email,phone,contact_preference,consent_status,consent_at,consent_text,requested_service,urgency,service_area,request_summary,created_at,workflow_run_id")
      .eq("id", requestId)
      .eq("workspace_id", workspace.id)
      .maybeSingle();
    if (requestError) throw requestError;
    if (!businessRequest) return privateJson({ error: "Business request not found in this workspace." }, { status: 404 });
    if (businessRequest.industry !== "home_services" && businessRequest.industry !== "private_clinic") {
      return privateJson({ error: "This workflow dispatch path supports the configured Home Services and Private Clinic pilots only." }, { status: 409 });
    }

    const { data: workflow, error: workflowError } = await supabase.from("workflows")
      .select("id,workspace_id,version,definition,status")
      .eq("id", body.workflowId)
      .eq("workspace_id", workspace.id)
      .maybeSingle();
    if (workflowError) throw workflowError;
    if (!workflow) return privateJson({ error: "Workflow not found in this workspace." }, { status: 404 });
    const workflowStatus = String(workflow.status).toLowerCase();
    if (mode === "live" && workflowStatus !== "active") {
      return privateJson({ error: "Live dispatch requires a workflow that has passed the explicit activation checks." }, { status: 409 });
    }
    if (mode === "dry_run" && !["draft", "active"].includes(workflowStatus)) {
      return privateJson({ error: "Safe tests are available only for saved draft or active workflows." }, { status: 409 });
    }

    if (!isRecord(workflow.definition) || workflow.definition.format !== "aivanta-registry-v1") {
      return privateJson({ error: "Choose a saved draft or active registered workflow with a validated approval step." }, { status: 422 });
    }
    const checked = validateRegisteredSteps(workflow.definition.steps);
    if (!checked.steps) return privateJson({ error: checked.error || "The saved workflow is invalid." }, { status: 422 });
    const steps = checked.steps;
    if (!isApprovalFirstWorkflow(steps)) {
      return privateJson({
        error: "This request requires a manual trigger followed immediately by human approval before any other action.",
        code: "APPROVAL_MUST_BE_FIRST_ACTION",
      }, { status: 422 });
    }

    if (businessRequest.industry === "private_clinic" && !isPrivateClinicPilotWorkflow(steps)) {
      return privateJson({
        error: "Private Clinic workflows are limited to manual intake, human approval, administrative qualification and an internal staff notification. Patient messaging, appointment booking, clinical assessment and arbitrary external actions are not enabled.",
        code: "PRIVATE_CLINIC_PILOT_SCOPE",
      }, { status: 422 });
    }

    if (mode === "live" && businessRequest.industry === "home_services") {
      if (!isHomeServicesLivePilotWorkflow(steps)) {
        return privateJson({
          error: "The first live Home Services pilot supports only manual intake, human approval, workspace-routed AI qualification and internal Slack notification. Payments, bookings, customer messaging, CRM writes and arbitrary HTTP actions are not enabled.",
          code: "HOME_SERVICES_LIVE_PILOT_SCOPE",
        }, { status: 422 });
      }
      if (steps.some((step) => referencesCustomerIdentity(step.input))) {
        return privateJson({
          error: "The first live Home Services pilot must not pass customer names, contact details or consent wording into workflow prompts or messages.",
          code: "HOME_SERVICES_CUSTOMER_IDENTITY_REFERENCE",
        }, { status: 422 });
      }
      const outboundChannels = steps.map(channelForStep).filter((channel): channel is CustomerContactChannel => channel !== null);
      if (outboundChannels.includes("unsupported")) {
        return privateJson({ error: "This request cannot use Telegram or Discord as a customer-contact channel. Use the recorded email, phone or WhatsApp preference." }, { status: 409 });
      }
      if ((outboundChannels.includes("phone") || outboundChannels.includes("whatsapp")) &&
          (typeof businessRequest.phone !== "string" || !/^\+[1-9]\d{7,14}$/.test(businessRequest.phone))) {
        return privateJson({
          error: "For live SMS or WhatsApp, save the customer's phone number in E.164 format (for example, +2348012345678).",
        }, { status: 409 });
      }
      if (outboundChannels.length > 0) {
        if (businessRequest.consent_status !== "granted" || !businessRequest.consent_at || !businessRequest.consent_text) {
          return privateJson({ error: "Record explicit customer consent before a live workflow containing an outbound contact action." }, { status: 409 });
        }
        if (outboundChannels.some((channel) => channel !== businessRequest.contact_preference)) {
          return privateJson({ error: "The workflow's outbound contact channel must match the customer's recorded preference." }, { status: 409 });
        }
        for (const step of steps) {
          const channel = channelForStep(step);
          if (channel && channel !== "unsupported" && !targetsSavedCustomerContact(step, channel)) {
            return privateJson({
              error: "Customer contact actions must target the exact email or phone number saved on this business request. Fixed or alternate recipients are blocked.",
            }, { status: 409 });
          }
        }
      }
    }

    // Every live business-request dispatch, including the Private Clinic pilot,
    // must pass the same provider/connection/runtime policy before a durable job
    // is created. Industry-specific scope checks above remain stricter.
    if (mode === "live") {
      const livePolicyError = validateDurableLiveSteps(steps);
      if (livePolicyError) {
        return privateJson({ error: "This workflow is not approved for live execution.", code: livePolicyError }, { status: 403 });
      }
    }

    const idempotencyKey = deterministicIdempotencyKey(workspace.id, requestId, workflow.id, workflow.version, mode);
    // Preserve the Home Services RPC as a compatibility wrapper; both paths
    // ultimately use the same canonical business-request dispatcher and queue.
    const dispatchProcedure = businessRequest.industry === "private_clinic"
      ? "dispatch_business_request_workflow"
      : "dispatch_home_services_request_workflow";
    const { data, error } = await db.rpc(dispatchProcedure, {
      p_workspace_id: workspace.id,
      p_request_id: requestId,
      p_workflow_id: workflow.id,
      p_workflow_version: workflow.version,
      p_created_by: user.id,
      p_idempotency_key: idempotencyKey,
      p_max_attempts: mode === "live" ? durableLiveRetryAttempts(steps) : 5,
      p_execution_mode: mode,
    });
    if (error || !isRecord(data) || typeof data.job_id !== "string" || typeof data.run_id !== "string") {
      const code = error?.code;
      if (code === "P0002") return privateJson({ error: "Business request not found in this workspace." }, { status: 404 });
      if (code === "42501") return privateJson({ error: "The execution actor is not authorized for this workspace." }, { status: 403 });
      if (code === "23505" || code === "23514") return privateJson({ error: error?.message || "This business request cannot be dispatched again." }, { status: 409 });
      if (code === "22023") return privateJson({ error: error?.message || "The workflow is not eligible for this request." }, { status: 422 });
      if (code === "P0001" && error?.message === "AIVANTA_SUBSCRIPTION_INACTIVE") return privateJson({ error: "This workspace subscription is inactive." }, { status: 402 });
      if (code === "P0001" && error?.message === "AIVANTA_WORKFLOW_EXECUTION_LIMIT_REACHED") return privateJson({ error: "The workspace execution allowance has been reached." }, { status: 402 });
      if (error) throw error;
      throw new Error("DISPATCH_RESULT_INVALID");
    }

    const result = data as { job_id: string; run_id: string; duplicate?: boolean };
    after(async () => {
      try {
        const workerResult = await runDurableWorker();
        console.info("Business request workflow wake-up completed.", { jobId: result.job_id, status: workerResult });
      } catch (workerError) {
        const errorCode = workerError instanceof Error && /^[A-Z0-9_]{1,64}$/.test(workerError.message)
          ? workerError.message : "WORKER_WAKEUP_FAILED";
        console.error("Business request workflow wake-up failed.", { errorCode, jobId: result.job_id });
      }
    });

    return privateJson({
      businessRequestId: requestId,
      jobId: result.job_id,
      runId: result.run_id,
      status: result.duplicate ? "existing" : "queued",
      mode,
      duplicate: result.duplicate === true,
    }, { status: result.duplicate ? 200 : 202 });
  } catch (error) {
    console.error("Business request workflow dispatch failed.", {
      errorCode: error instanceof Error && /^[A-Z0-9_]{1,64}$/.test(error.message) ? error.message : "BUSINESS_REQUEST_DISPATCH_FAILED",
    });
    return privateJson({ error: "Could not dispatch this business request." }, { status: 500 });
  }
}
