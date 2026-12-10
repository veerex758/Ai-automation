import { NextResponse, type NextRequest } from "next/server";
import { businessRequestInputSchema } from "@/lib/business-requests/schema";
import { createClient } from "@/lib/supabase/server";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0" };
const statuses = ["new", "needs_review", "approved", "scheduled", "in_progress", "completed", "cancelled", "closed"] as const;
const industries = ["home_services", "private_clinic"] as const;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
    }

    const workspace = await getOrCreateDefaultWorkspace(supabase);
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.view"))) {
      return NextResponse.json({ error: "Workspace operations.view permission required." }, { status: 403, headers });
    }

    // The authenticated user is authorized above. Use the server-only client because
    // authenticated clients have no direct table privileges; every query is workspace-scoped.
    const db = createAdminClient();
    const params = request.nextUrl.searchParams;
    const industry = params.get("industry");
    const status = params.get("status");
    if (industry && !industries.includes(industry as typeof industries[number])) {
      return NextResponse.json({ error: "Unsupported business-request industry." }, { status: 400, headers });
    }
    if (status && !statuses.includes(status as typeof statuses[number])) {
      return NextResponse.json({ error: "Unsupported business-request status." }, { status: 400, headers });
    }
    const limit = Math.max(1, Math.min(100, Number(params.get("limit") ?? 50) || 50));
    const offset = Math.max(0, Math.min(10000, Number(params.get("offset") ?? 0) || 0));

    let query = db.from("workspace_business_requests")
      .select(
        "id,industry,request_type,source,customer_name,email,phone,contact_preference,consent_status,consent_at,consent_text,requested_service,urgency,service_area,request_summary,preferred_appointment_at,status,workflow_run_id,assigned_to,follow_up_at,outcome_code,created_at,updated_at",
        { count: "exact" },
      )
      .eq("workspace_id", workspace.id)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (industry) query = query.eq("industry", industry);
    if (status) query = query.eq("status", status);

    const { data, error, count } = await query;
    if (error) throw error;

    const requestRows = data ?? [];
    // Each business request points to its latest durable workflow run. Read only
    // safe queue metadata; never return job payloads, workflow definitions,
    // checkpoints, lease tokens or provider output to the request inbox.
    const executionByRun = new Map<string, {
      status: "queued" | "running" | "retry_wait" | "waiting" | "succeeded" | "dead_letter" | "cancelled";
      attempts: number;
      max_attempts: number;
      available_at: string;
    }>();
    const runIds = Array.from(new Set(requestRows
      .map((row) => row.workflow_run_id)
      .filter((runId): runId is string => typeof runId === "string" && runId.length > 0)));
    if (runIds.length > 0) {
      const { data: jobs, error: jobsError } = await db.from("execution_jobs")
        .select("run_id,status,attempts,max_attempts,available_at,created_at")
        .eq("workspace_id", workspace.id)
        .in("run_id", runIds)
        .order("created_at", { ascending: false });
      if (jobsError) throw jobsError;
      const allowedExecutionStatuses = new Set([
        "queued", "running", "retry_wait", "waiting", "succeeded", "dead_letter", "cancelled",
      ]);
      for (const job of jobs ?? []) {
        if (typeof job.run_id !== "string" || executionByRun.has(job.run_id)) continue;
        if (typeof job.status !== "string" || !allowedExecutionStatuses.has(job.status)) continue;
        executionByRun.set(job.run_id, {
          status: job.status as "queued" | "running" | "retry_wait" | "waiting" | "succeeded" | "dead_letter" | "cancelled",
          attempts: Number.isInteger(job.attempts) ? job.attempts : 0,
          max_attempts: Number.isInteger(job.max_attempts) ? job.max_attempts : 0,
          available_at: typeof job.available_at === "string" ? job.available_at : "",
        });
      }
    }
    const lifecycleByRequest = new Map<string, Array<{
      actor: "you" | "workspace_member" | "system";
      created_at: string;
      changed_fields: string[];
    }>>();
    if (requestRows.length > 0) {
      const requestIds = requestRows.map((row) => row.id);
      const { data: events, error: auditError } = await db.from("audit_events")
        .select("resource_id,actor_user_id,created_at,metadata")
        .eq("workspace_id", workspace.id)
        .eq("resource_type", "workspace_business_request")
        .eq("event_type", "business_request.updated")
        .in("resource_id", requestIds)
        .order("created_at", { ascending: false })
        .limit(Math.min(500, requestIds.length * 8));
      if (auditError) throw auditError;

      const allowedChangedFields = new Set(["status", "assigned_to", "follow_up_at", "outcome_code"]);
      for (const event of events ?? []) {
        if (typeof event.resource_id !== "string" || typeof event.created_at !== "string") continue;
        const metadata = event.metadata && typeof event.metadata === "object" && !Array.isArray(event.metadata)
          ? event.metadata as Record<string, unknown> : {};
        const changedFields = Array.isArray(metadata.changed_fields)
          ? metadata.changed_fields.filter((field): field is string =>
              typeof field === "string" && allowedChangedFields.has(field))
          : [];
        const history = lifecycleByRequest.get(event.resource_id) ?? [];
        if (history.length < 3) {
          history.push({
            actor: event.actor_user_id === user.id ? "you" : event.actor_user_id ? "workspace_member" : "system",
            created_at: event.created_at,
            changed_fields: changedFields,
          });
          lifecycleByRequest.set(event.resource_id, history);
        }
      }
    }

    return NextResponse.json({
      requests: requestRows.map((row) => ({
        ...row,
        execution_state: typeof row.workflow_run_id === "string"
          ? executionByRun.get(row.workflow_run_id) ?? null
          : null,
        lifecycle_events: lifecycleByRequest.get(row.id) ?? [],
      })),
      total: count ?? 0,
      limit,
      offset,
      currentUserId: user.id,
      workspace: { id: workspace.id, name: workspace.name },
    }, { headers });
  } catch (error) {
    console.error("Business request list failed", error);
    return NextResponse.json({ error: "Could not load business requests." }, { status: 500, headers });
  }
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
    }

    const workspace = await getOrCreateDefaultWorkspace(supabase);
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.manage"))) {
      return NextResponse.json({ error: "Workspace operations.manage permission required." }, { status: 403, headers });
    }

    // Permission is checked before this privileged client is created or used.
    const db = createAdminClient();
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 8192) {
      return NextResponse.json({ error: "Business request input exceeds 8 KiB." }, { status: 413, headers });
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400, headers });
    }
    if (!isRecord(body)) {
      return NextResponse.json({ error: "Business request input must be a JSON object." }, { status: 400, headers });
    }

    const parsed = businessRequestInputSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({
        error: "Business request input is invalid.",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map(String).join("."),
          message: issue.message,
        })),
      }, { status: 400, headers });
    }

    const input = parsed.data;
    // This authenticated route is for staff-entered requests only. Future public
    // web-form/webhook ingress must use a separately verified server-side path.
    if (input.source !== "manual") {
      return NextResponse.json({ error: "This endpoint accepts staff-entered requests only." }, { status: 400, headers });
    }
    if (input.sourceEventId) {
      const { data: prior, error: priorError } = await db.from("workspace_business_requests")
        .select("id,industry,request_type,status,created_at")
        .eq("workspace_id", workspace.id)
        .eq("source", input.source)
        .eq("source_event_id", input.sourceEventId)
        .maybeSingle();
      if (priorError) throw priorError;
      if (prior) return NextResponse.json({ request: prior, duplicate: true }, { status: 200, headers });
    }

    const row = {
      workspace_id: workspace.id,
      industry: input.industry,
      request_type: input.requestType,
      source: input.source,
      source_event_id: input.sourceEventId ?? null,
      customer_name: input.customerName,
      email: input.email ?? null,
      phone: input.phone ?? null,
      contact_preference: input.contactPreference,
      consent_status: input.consentStatus,
      consent_at: input.consentAt ?? null,
      consent_text: input.consentText ?? null,
      requested_service: input.requestedService,
      urgency: input.industry === "home_services" ? input.urgency : null,
      service_area: input.industry === "home_services" ? input.serviceArea ?? null : null,
      request_summary: input.industry === "home_services" ? input.requestSummary ?? null : null,
      preferred_appointment_at: input.industry === "private_clinic" && input.preferredAppointmentAt
        ? new Date(input.preferredAppointmentAt).toISOString() : null,
      created_by: user.id,
    };

    const { data: created, error } = await db.from("workspace_business_requests")
      .insert(row)
      .select("id,industry,request_type,status,customer_name,requested_service,urgency,created_at")
      .single();

    if (error?.code === "23505" && input.sourceEventId) {
      const { data: prior, error: priorError } = await db.from("workspace_business_requests")
        .select("id,industry,request_type,status,created_at")
        .eq("workspace_id", workspace.id)
        .eq("source", input.source)
        .eq("source_event_id", input.sourceEventId)
        .maybeSingle();
      if (priorError) throw priorError;
      if (prior) return NextResponse.json({ request: prior, duplicate: true }, { status: 200, headers });
    }
    if (error) throw error;
    return NextResponse.json({ request: created, duplicate: false }, { status: 201, headers });
  } catch (error) {
    console.error("Business request creation failed", error);
    return NextResponse.json({ error: "Could not create this business request." }, { status: 500, headers });
  }
}
