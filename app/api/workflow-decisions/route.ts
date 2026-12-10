import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0" };

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
    const workspace = await getOrCreateDefaultWorkspace(supabase);
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.view"))) {
      return NextResponse.json({ error: "Workspace operations.view permission required." }, { status: 403, headers });
    }

    const status = request.nextUrl.searchParams.get("status") ?? "pending";
    if (!["pending", "approved", "rejected", "expired", "invalidated", "all"].includes(status)) {
      return NextResponse.json({ error: "Unsupported decision status." }, { status: 400, headers });
    }
    const limit = Math.max(1, Math.min(100, Number(request.nextUrl.searchParams.get("limit") ?? 50) || 50));
    const db = createAdminClient();
    let query = db.from("workflow_run_decisions")
      .select("id,workflow_id,run_id,job_id,workflow_version,step_id,title,description,status,requested_at,expires_at,decided_at,decision_note")
      .eq("workspace_id", workspace.id)
      .order("requested_at", { ascending: false })
      .limit(limit);
    if (status !== "all") query = query.eq("status", status);
    const [{ data, error }, canResolve] = await Promise.all([
      query,
      hasWorkspacePermission(supabase, workspace.id, user.id, "operations.manage"),
    ]);
    if (error) throw error;

    const rows = data ?? [];
    const workflowNames = new Map<string, string>();
    const requestByRun = new Map<string, {
      id: string;
      industry: string;
      request_type: string;
      requested_service: string;
      urgency: string | null;
      service_area: string | null;
      preferred_appointment_at: string | null;
    }>();

    if (rows.length > 0) {
      const workflowIds = Array.from(new Set(rows.map((row) => row.workflow_id)));
      const runIds = Array.from(new Set(rows.map((row) => row.run_id)));
      const [workflowResult, requestResult] = await Promise.all([
        db.from("workflows")
          .select("id,name")
          .eq("workspace_id", workspace.id)
          .in("id", workflowIds),
        // Deliberately omit customer identity, contact details, consent wording
        // and free-text summaries. Clinic context stays administrative-only.
        db.from("workspace_business_requests")
          .select("id,workflow_run_id,industry,request_type,requested_service,urgency,service_area,preferred_appointment_at")
          .eq("workspace_id", workspace.id)
          .in("workflow_run_id", runIds),
      ]);
      if (workflowResult.error) throw workflowResult.error;
      if (requestResult.error) throw requestResult.error;

      for (const workflow of workflowResult.data ?? []) {
        if (typeof workflow.id === "string" && typeof workflow.name === "string") {
          workflowNames.set(workflow.id, workflow.name);
        }
      }
      for (const request of requestResult.data ?? []) {
        if (typeof request.workflow_run_id === "string" && typeof request.id === "string") {
          requestByRun.set(request.workflow_run_id, {
            id: request.id,
            industry: request.industry,
            request_type: request.request_type,
            requested_service: request.requested_service,
            urgency: request.urgency,
            service_area: request.service_area,
            preferred_appointment_at: request.preferred_appointment_at,
          });
        }
      }
    }

    return NextResponse.json({
      decisions: rows.map((decision) => ({
        ...decision,
        workflow_name: workflowNames.get(decision.workflow_id) ?? null,
        business_request: requestByRun.get(decision.run_id) ?? null,
      })),
      canResolve,
      workspace: { id: workspace.id, name: workspace.name },
    }, { headers });
  } catch (error) {
    console.error("Workflow decision inbox failed", error);
    return NextResponse.json({ error: "Could not load workflow decisions." }, { status: 500, headers });
  }
}
