import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const statuses = ["new", "needs_review", "approved", "scheduled", "in_progress", "completed", "cancelled", "closed"] as const;
const homeOutcomes = [
  "callback_scheduled", "estimate_requested", "inspection_requested", "service_scheduled",
  "service_completed", "not_proceeded", "unreachable", "declined", "cancelled",
] as const;
const clinicOutcomes = [
  "appointment_request_received", "staff_follow_up_required",
  "not_proceeded", "unreachable", "declined", "cancelled",
] as const;

type Context = { params: Promise<{ requestId: string }> };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export async function PATCH(request: NextRequest, context: Context) {
  try {
    const { requestId } = await context.params;
    if (!uuid.test(requestId)) {
      return NextResponse.json({ error: "Invalid business request ID." }, { status: 400, headers });
    }

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
    }

    const workspace = await getOrCreateDefaultWorkspace(supabase);
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.manage"))) {
      return NextResponse.json({ error: "Workspace operations.manage permission required." }, { status: 403, headers });
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 4096) {
      return NextResponse.json({ error: "Business request update exceeds 4 KiB." }, { status: 413, headers });
    }
    let body: unknown;
    try { body = JSON.parse(raw); }
    catch { return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400, headers }); }
    if (!isRecord(body)) {
      return NextResponse.json({ error: "Business request update must be a JSON object." }, { status: 400, headers });
    }

    const keys = Object.keys(body);
    const allowedKeys = ["status", "assignedTo", "followUpAt", "outcomeCode"];
    if (keys.length === 0 || keys.some((key) => !allowedKeys.includes(key))) {
      return NextResponse.json({ error: "Update only status, assignedTo, followUpAt or outcomeCode." }, { status: 400, headers });
    }

    const db = createAdminClient();
    const { data: existing, error: lookupError } = await db.from("workspace_business_requests")
      .select("id,industry")
      .eq("id", requestId)
      .eq("workspace_id", workspace.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!existing) {
      return NextResponse.json({ error: "Business request not found in this workspace." }, { status: 404, headers });
    }

    const changes: Record<string, unknown> = {};
    if (Object.hasOwn(body, "status")) {
      if (typeof body.status !== "string" || !statuses.includes(body.status as typeof statuses[number])) {
        return NextResponse.json({ error: "Choose a supported request status." }, { status: 400, headers });
      }
      if (existing.industry === "private_clinic" && body.status === "scheduled") {
        return NextResponse.json({
          error: "Clinic appointment scheduling is not enabled. Keep this request in staff review until a booking integration is verified.",
        }, { status: 409, headers });
      }
      changes.status = body.status;
    }

    if (Object.hasOwn(body, "assignedTo")) {
      if (body.assignedTo !== null && (typeof body.assignedTo !== "string" || !uuid.test(body.assignedTo))) {
        return NextResponse.json({ error: "Assignee must be a valid workspace member ID or null." }, { status: 400, headers });
      }
      changes.assignedTo = body.assignedTo;
    }

    if (Object.hasOwn(body, "followUpAt")) {
      if (body.followUpAt !== null &&
          (typeof body.followUpAt !== "string" ||
           !/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,3})?)?(?:Z|[+-]\\d{2}:\\d{2})$/.test(body.followUpAt) ||
           !Number.isFinite(Date.parse(body.followUpAt)))) {
        return NextResponse.json({ error: "Follow-up time must be a valid ISO timestamp with a timezone." }, { status: 400, headers });
      }
      changes.followUpAt = body.followUpAt;
    }

    if (Object.hasOwn(body, "outcomeCode")) {
      const outcomes = existing.industry === "private_clinic" ? clinicOutcomes : homeOutcomes;
      if (body.outcomeCode !== null &&
          (typeof body.outcomeCode !== "string" || !outcomes.includes(body.outcomeCode as never))) {
        return NextResponse.json({ error: "Choose an outcome available for this request's industry." }, { status: 400, headers });
      }
      changes.outcomeCode = body.outcomeCode;
    }

    const { data, error } = await db.rpc("update_workspace_business_request", {
      p_workspace_id: workspace.id,
      p_request_id: requestId,
      p_actor_user_id: user.id,
      p_changes: changes,
    });
    if (error) {
      if (error.code === "P0002") {
        return NextResponse.json({ error: "Business request not found in this workspace." }, { status: 404, headers });
      }
      if (error.code === "42501") {
        return NextResponse.json({ error: "The selected assignee must be a member of this workspace." }, { status: 403, headers });
      }
      if (error.code === "22023" || error.code === "23514") {
        return NextResponse.json({ error: error.message || "Business request update is invalid." }, { status: 400, headers });
      }
      throw error;
    }

    return NextResponse.json({ success: true, request: data }, { headers });
  } catch (error) {
    console.error("Business request update failed", error);
    return NextResponse.json({ error: "Could not update this business request." }, { status: 500, headers });
  }
}
