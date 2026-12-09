-- Cover the workflow-run decision foreign keys for efficient parent updates/deletes.
-- Existing workspace/run/job lookup indexes serve the inbox; these cover referential checks.

create index if not exists workflow_run_decisions_requested_by_idx
  on public.workflow_run_decisions(requested_by)
  where requested_by is not null;

create index if not exists workflow_run_decisions_decided_by_idx
  on public.workflow_run_decisions(decided_by)
  where decided_by is not null;

create index if not exists workflow_run_decisions_run_scope_fk_idx
  on public.workflow_run_decisions(run_id, workspace_id, workflow_id, workflow_version);

create index if not exists workflow_run_decisions_job_scope_fk_idx
  on public.workflow_run_decisions(job_id, workspace_id, workflow_id, run_id, workflow_version);
