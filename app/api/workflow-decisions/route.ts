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
    return NextResponse.json({
      decisions: data ?? [],
      canResolve,
      workspace: { id: workspace.id, name: workspace.name },
    }, { headers });
  } catch (error) {
    console.error("Workflow decision inbox failed", error);
    return NextResponse.json({ error: "Could not load workflow decisions." }, { status: 500, headers });
  }
}
