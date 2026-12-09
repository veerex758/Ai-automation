import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { hasWorkspacePermission } from "@/lib/supabase/permissions";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0" };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Context = { params: Promise<{ decisionId: string }> };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export async function POST(request: NextRequest, context: Context) {
  try {
    const { decisionId } = await context.params;
    if (!uuid.test(decisionId)) return NextResponse.json({ error: "Invalid decision ID." }, { status: 400, headers });

    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
    const workspace = await getOrCreateDefaultWorkspace(supabase);
    if (!(await hasWorkspacePermission(supabase, workspace.id, user.id, "operations.manage"))) {
      return NextResponse.json({ error: "Workspace operations.manage permission required to resolve a decision." }, { status: 403, headers });
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > 2000) return NextResponse.json({ error: "Decision input exceeds 2 KiB." }, { status: 413, headers });
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400, headers }); }
    if (!isRecord(body)) return NextResponse.json({ error: "Decision input must be a JSON object." }, { status: 400, headers });
    if (body.decision !== "approved" && body.decision !== "rejected") {
      return NextResponse.json({ error: "Choose approve or reject." }, { status: 400, headers });
    }
    if (body.note !== undefined && (typeof body.note !== "string" || body.note.trim().length > 500)) {
      return NextResponse.json({ error: "Decision note must be 500 characters or fewer." }, { status: 400, headers });
    }

    const db = createAdminClient();
    const { data: existing, error: lookupError } = await db.from("workflow_run_decisions")
      .select("id,status")
      .eq("id", decisionId)
      .eq("workspace_id", workspace.id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!existing) return NextResponse.json({ error: "Decision not found in this workspace." }, { status: 404, headers });

    const { data, error } = await db.rpc("resolve_workflow_run_decision", {
      p_decision_id: decisionId,
      p_actor_user_id: user.id,
      p_decision: body.decision,
      p_decision_note: typeof body.note === "string" ? body.note.trim() || null : null,
    });
    if (error) throw error;
    const result = typeof data === "string" ? data : isRecord(data) && typeof data.result_status === "string" ? data.result_status : null;

    if (result === "approved" || result === "rejected") {
      return NextResponse.json({ success: true, status: result, decisionId }, { headers });
    }
    if (result === "not_ready" || result === "checkpoint_not_ready") {
      return NextResponse.json({ error: "The workflow has not reached its approval checkpoint yet. Refresh and try again.", status: result }, { status: 409, headers });
    }
    if (result === "expired" || result === "invalidated" || result === "already_resolved") {
      return NextResponse.json({ error: "This decision is no longer available.", status: result }, { status: 409, headers });
    }
    if (result === "not_found") return NextResponse.json({ error: "Decision not found." }, { status: 404, headers });
    return NextResponse.json({ error: "The decision could not be resolved.", status: result ?? "unknown" }, { status: 409, headers });
  } catch (error) {
    console.error("Workflow decision resolution failed", error);
    return NextResponse.json({ error: "Could not resolve this workflow decision." }, { status: 500, headers });
  }
}
