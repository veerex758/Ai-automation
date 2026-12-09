import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getOrCreateDefaultWorkspace } from "@/lib/supabase/workspace";
import { getRequestId, logOperationalEvent } from "@/lib/observability/safe-log.cjs";
import failureExplanations from "@/lib/workflows/failure-explanations.cjs";

const { explainWorkflowFailure } = failureExplanations;

const limit = 50;

export async function GET(request: NextRequest) {
  const requestId = getRequestId(request.headers.get("x-request-id"));
  const headers = { "Cache-Control": "private, no-store, max-age=0", "x-request-id": requestId };
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: "Authentication required." }, { status: 401, headers });
    }

    const workspace = await getOrCreateDefaultWorkspace(supabase);
    const { data: runs, error: runsError } = await supabase
      .from("workflow_runs")
      .select("id, workflow_id, mode, status, workflow_version, created_at, duration_ms, error_message")
      .eq("workspace_id", workspace.id)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (runsError) throw runsError;
    const rows = runs ?? [];
    const workflowIds = [...new Set(rows.map((run) => run.workflow_id))];
    const names = new Map<string, string>();

    if (workflowIds.length) {
      const { data: workflows, error: workflowsError } = await supabase
        .from("workflows")
        .select("id, name")
        .eq("workspace_id", workspace.id)
        .in("id", workflowIds);
      if (workflowsError) throw workflowsError;
      for (const workflow of workflows ?? []) names.set(workflow.id, workflow.name);
    }

    const failedRunIds = rows.filter((run) => run.status === "failed").map((run) => run.id);
    const failedStepsByRun = new Map<string, { title: string; result: unknown }>();
    if (failedRunIds.length) {
      const { data: failedSteps, error: failedStepsError } = await supabase
        .from("workflow_run_steps")
        .select("run_id, title, result, position")
        .eq("workspace_id", workspace.id)
        .in("run_id", failedRunIds)
        .eq("status", "failed")
        .order("position", { ascending: true });
      if (failedStepsError) throw failedStepsError;
      for (const step of failedSteps ?? []) {
        if (!failedStepsByRun.has(step.run_id)) {
          failedStepsByRun.set(step.run_id, { title: step.title, result: step.result });
        }
      }
    }

    return NextResponse.json({
      runs: rows.map((run) => {
        const failedStep = failedStepsByRun.get(run.id);
        const stepResult = failedStep?.result && typeof failedStep.result === "object" && !Array.isArray(failedStep.result)
          ? failedStep.result as Record<string, unknown>
          : {};
        const failure = run.status === "failed"
          ? {
              ...(failedStep ? { stepTitle: failedStep.title } : {}),
              ...explainWorkflowFailure(run.error_message, stepResult.error, stepResult.message),
            }
          : null;
        return {
          id: run.id,
          workflowId: run.workflow_id,
          workflowName: names.get(run.workflow_id) ?? "Deleted workflow",
          mode: run.mode,
          status: run.status,
          workflowVersion: run.workflow_version,
          createdAt: run.created_at,
          durationMs: run.duration_ms,
          ...(failure ? { failure } : {}),
        };
      }),
      workspace: { id: workspace.id, name: workspace.name },
      limit,
    }, { headers });
  } catch {
    logOperationalEvent({
      event: "activity_list",
      requestId,
      route: "/api/activity",
      outcome: "failure",
      statusCode: 500,
      errorCode: "ACTIVITY_LIST_FAILED",
    });
    return NextResponse.json({ error: "Could not load activity. Please try again." }, { status: 500, headers });
  }
}
