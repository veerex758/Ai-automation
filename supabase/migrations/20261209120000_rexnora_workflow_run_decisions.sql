-- Generic per-run human decisions use the existing durable execution job,
-- checkpoint and workspace audit log. This is not a second queue.
create unique index if not exists workflow_runs_decision_scope_uidx
  on public.workflow_runs(id, workspace_id, workflow_id, workflow_version);

create unique index if not exists execution_jobs_decision_scope_uidx
  on public.execution_jobs(id, workspace_id, workflow_id, run_id, workflow_version);

create table if not exists public.workflow_run_decisions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  workflow_id uuid not null,
  run_id uuid not null,
  job_id uuid not null,
  workflow_version integer not null check (workflow_version > 0),
  step_id varchar(64) not null check (step_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  request_key varchar(200) not null,
  title varchar(160) not null check (length(trim(title)) between 1 and 160),
  description varchar(500),
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','expired','invalidated')),
  requested_by uuid references auth.users(id) on delete set null,
  requested_at timestamptz not null default now(),
  expires_at timestamptz not null,
  decided_by uuid references auth.users(id) on delete set null,
  decided_at timestamptz,
  decision_note varchar(500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint workflow_run_decisions_request_key_unique unique(workspace_id, request_key),
  constraint workflow_run_decisions_job_step_unique unique(job_id, step_id),
  constraint workflow_run_decisions_expiry_order check (expires_at > requested_at),
  constraint workflow_run_decisions_resolution_consistent check (
    (status = 'pending' and decided_at is null and decided_by is null)
    or (status <> 'pending' and decided_at is not null)
  ),
  constraint workflow_run_decisions_run_scope_fk
    foreign key (run_id, workspace_id, workflow_id, workflow_version)
    references public.workflow_runs(id, workspace_id, workflow_id, workflow_version)
    on delete cascade,
  constraint workflow_run_decisions_job_scope_fk
    foreign key (job_id, workspace_id, workflow_id, run_id, workflow_version)
    references public.execution_jobs(id, workspace_id, workflow_id, run_id, workflow_version)
    on delete cascade
);

create index if not exists workflow_run_decisions_workspace_pending_idx
  on public.workflow_run_decisions(workspace_id, requested_at desc)
  where status = 'pending';
create index if not exists workflow_run_decisions_expiry_idx
  on public.workflow_run_decisions(expires_at, id)
  where status = 'pending';
create index if not exists workflow_run_decisions_run_idx
  on public.workflow_run_decisions(workspace_id, run_id, requested_at);

alter table public.workflow_run_decisions enable row level security;
revoke all on public.workflow_run_decisions from public, anon, authenticated, service_role;
grant select on public.workflow_run_decisions to service_role;

drop trigger if exists workflow_run_decisions_set_updated_at on public.workflow_run_decisions;
create trigger workflow_run_decisions_set_updated_at
  before update on public.workflow_run_decisions
  for each row execute function public.set_updated_at();

create or replace function public.create_workflow_run_decision(
  p_job_id uuid,
  p_lease_token uuid,
  p_step_id text,
  p_title text,
  p_description text default null,
  p_expires_in_seconds integer default 86400
)
returns table(decision_id uuid, decision_status text, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  job_row public.execution_jobs%rowtype;
  run_row public.workflow_runs%rowtype;
  decision_row public.workflow_run_decisions%rowtype;
  inserted_id uuid;
  request_key_value text;
  prior_audit_flag text;
begin
  if p_job_id is null or p_lease_token is null
     or p_step_id is null or length(p_step_id) not between 1 and 64
     or p_title is null or length(btrim(p_title)) not between 1 and 160
     or (p_description is not null and length(p_description) > 500)
     or p_expires_in_seconds is null
     or p_expires_in_seconds not between 60 and 604800 then
    raise exception using errcode = '22023', message = 'Invalid workflow decision request';
  end if;

  select * into job_row
  from public.execution_jobs j
  where j.id = p_job_id
    and j.status = 'running'
    and j.lease_token = p_lease_token
    and j.lease_until > now()
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Execution lease lost';
  end if;

  if jsonb_typeof(job_row.workflow_definition -> 'steps') <> 'array'
     or not exists (
       select 1
       from jsonb_array_elements(job_row.workflow_definition -> 'steps') as saved_step(step)
       where step ->> 'id' = p_step_id
         and step ->> 'nodeId' = 'approval'
         and step ->> 'operationId' = 'request'
         and step ->> 'kind' = 'action'
     ) then
    raise exception using errcode = '22023', message = 'Workflow decision step is not present in the saved definition';
  end if;

  select * into run_row
  from public.workflow_runs r
  where r.id = job_row.run_id
    and r.workspace_id = job_row.workspace_id
    and r.workflow_id = job_row.workflow_id
    and r.workflow_version = job_row.workflow_version
    and r.status = 'running'
  for share;

  if not found then
    raise exception using errcode = '22023', message = 'Workflow run is no longer active';
  end if;

  request_key_value := 'workflow-run-decision:' || p_job_id::text || ':' || p_step_id;

  insert into public.workflow_run_decisions (
    workspace_id, workflow_id, run_id, job_id, workflow_version,
    step_id, request_key, title, description, requested_by, expires_at
  ) values (
    job_row.workspace_id, job_row.workflow_id, job_row.run_id, job_row.id, job_row.workflow_version,
    p_step_id, request_key_value, btrim(p_title), nullif(btrim(p_description), ''),
    run_row.created_by, now() + make_interval(secs => p_expires_in_seconds)
  )
  on conflict (workspace_id, request_key) do nothing
  returning id into inserted_id;

  if inserted_id is not null then
    select * into decision_row from public.workflow_run_decisions where id = inserted_id;
    prior_audit_flag := pg_catalog.current_setting('aivanta.allow_history_audit_write', true);
    perform pg_catalog.set_config('aivanta.allow_history_audit_write', 'on', true);
    insert into public.audit_events (
      workspace_id, actor_user_id, event_type, resource_type, resource_id, metadata
    ) values (
      job_row.workspace_id, run_row.created_by, 'workflow.decision.requested',
      'workflow_run_decision', inserted_id::text,
      pg_catalog.jsonb_build_object(
        'workflow_id', job_row.workflow_id,
        'workflow_version', job_row.workflow_version,
        'run_id', job_row.run_id,
        'job_id', job_row.id,
        'step_id', p_step_id,
        'expires_at', decision_row.expires_at
      )
    );
    perform pg_catalog.set_config('aivanta.allow_history_audit_write', coalesce(prior_audit_flag, ''), true);
  else
    select * into decision_row
    from public.workflow_run_decisions d
    where d.workspace_id = job_row.workspace_id
      and d.request_key = request_key_value;

    if not found or decision_row.job_id <> job_row.id or decision_row.step_id <> p_step_id then
      raise exception using errcode = '23505', message = 'Workflow decision idempotency conflict';
    end if;
  end if;

  return query select decision_row.id, decision_row.status, decision_row.expires_at;
end;
$$;

revoke all on function public.create_workflow_run_decision(uuid,uuid,text,text,text,integer) from public, anon, authenticated;
grant execute on function public.create_workflow_run_decision(uuid,uuid,text,text,text,integer) to service_role;

create or replace function public.resolve_workflow_run_decision(
  p_decision_id uuid,
  p_actor_user_id uuid,
  p_decision text,
  p_decision_note text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  decision_row public.workflow_run_decisions%rowtype;
  job_row public.execution_jobs%rowtype;
  run_row public.workflow_runs%rowtype;
  checkpoint_row public.execution_checkpoints%rowtype;
  prior_audit_flag text;
  final_status text;
begin
  if p_decision_id is null
     or p_actor_user_id is null
     or p_decision is null
     or p_decision not in ('approved','rejected')
     or (p_decision_note is not null and length(p_decision_note) > 500) then
    raise exception using errcode = '22023', message = 'Invalid workflow decision resolution';
  end if;

  select * into decision_row
  from public.workflow_run_decisions d
  where d.id = p_decision_id
  for update;

  if not found then return 'not_found'; end if;

  if decision_row.status <> 'pending' then
    if decision_row.status = p_decision then return decision_row.status; end if;
    return 'already_resolved';
  end if;

  select * into job_row
  from public.execution_jobs j
  where j.id = decision_row.job_id
    and j.workspace_id = decision_row.workspace_id
    and j.run_id = decision_row.run_id
    and j.workflow_id = decision_row.workflow_id
    and j.workflow_version = decision_row.workflow_version
  for update;

  if not found then return 'invalidated'; end if;

  select * into run_row
  from public.workflow_runs r
  where r.id = decision_row.run_id
    and r.workspace_id = decision_row.workspace_id
    and r.workflow_id = decision_row.workflow_id
    and r.workflow_version = decision_row.workflow_version
  for update;

  if not found or run_row.status <> 'running'
     or job_row.status in ('succeeded','dead_letter','cancelled')
     or job_row.cancel_requested_at is not null then
    return 'invalidated';
  end if;

  if job_row.status <> 'waiting' then return 'not_ready'; end if;

  select * into checkpoint_row
  from public.execution_checkpoints c
  where c.job_id = decision_row.job_id
    and c.workspace_id = decision_row.workspace_id
    and c.step_id = decision_row.step_id
    and c.status = 'succeeded'
  for update;

  if not found
     or checkpoint_row.output ->> 'decisionId' <> decision_row.id::text
     or checkpoint_row.output ->> 'status' <> 'pending' then
    return 'checkpoint_not_ready';
  end if;

  final_status := case when decision_row.expires_at <= now() then 'expired' else p_decision end;

  update public.workflow_run_decisions d
  set status = final_status,
      decided_by = case when final_status in ('approved','rejected') then p_actor_user_id else null end,
      decided_at = now(),
      decision_note = case when final_status in ('approved','rejected') then nullif(btrim(p_decision_note), '') else null end
  where d.id = decision_row.id;

  update public.execution_checkpoints c
  set output = c.output || pg_catalog.jsonb_build_object(
        'decisionId', decision_row.id,
        'status', final_status,
        'decidedAt', now(),
        'decisionNote', case when final_status in ('approved','rejected') then nullif(btrim(p_decision_note), '') else null end
      )
  where c.job_id = decision_row.job_id
    and c.workspace_id = decision_row.workspace_id
    and c.step_id = decision_row.step_id
    and c.status = 'succeeded'
    and c.output ->> 'decisionId' = decision_row.id::text;

  update public.execution_jobs j
  set available_at = now()
  where j.id = decision_row.job_id and j.workspace_id = decision_row.workspace_id
    and j.status = 'waiting';

  prior_audit_flag := pg_catalog.current_setting('aivanta.allow_history_audit_write', true);
  perform pg_catalog.set_config('aivanta.allow_history_audit_write', 'on', true);
  insert into public.audit_events (
    workspace_id, actor_user_id, event_type, resource_type, resource_id, metadata
  ) values (
    decision_row.workspace_id, case when final_status in ('approved','rejected') then p_actor_user_id else null end,
    'workflow.decision.' || final_status, 'workflow_run_decision', decision_row.id::text,
    pg_catalog.jsonb_build_object(
      'workflow_id', decision_row.workflow_id,
      'workflow_version', decision_row.workflow_version,
      'run_id', decision_row.run_id,
      'job_id', decision_row.job_id,
      'step_id', decision_row.step_id,
      'decision', final_status
    )
  );
  perform pg_catalog.set_config('aivanta.allow_history_audit_write', coalesce(prior_audit_flag, ''), true);

  return final_status;
end;
$$;

revoke all on function public.resolve_workflow_run_decision(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.resolve_workflow_run_decision(uuid,uuid,text,text) to service_role;

create or replace function public.expire_due_workflow_run_decisions(p_limit integer default 25)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  decision_row record;
  final_status text;
  affected integer := 0;
  prior_audit_flag text;
begin
  if p_limit is null or p_limit not between 1 and 100 then
    raise exception using errcode = '22023', message = 'Invalid workflow decision expiry limit';
  end if;

  for decision_row in
    select d.id, d.workspace_id, d.workflow_id, d.run_id, d.job_id, d.workflow_version,
      d.step_id, d.status, d.expires_at, j.status as job_status,
      j.cancel_requested_at, r.status as run_status, c.output as checkpoint_output
    from public.workflow_run_decisions d
    join public.execution_jobs j
      on j.id = d.job_id and j.workspace_id = d.workspace_id
    join public.workflow_runs r
      on r.id = d.run_id and r.workspace_id = d.workspace_id
    join public.execution_checkpoints c
      on c.job_id = d.job_id and c.workspace_id = d.workspace_id
        and c.step_id = d.step_id and c.status = 'succeeded'
    where (
      d.status = 'pending'
      and (
        d.expires_at <= now()
        or r.status <> 'running'
        or j.status in ('succeeded','dead_letter','cancelled')
        or j.cancel_requested_at is not null
      )
    ) or (
      d.status in ('expired','invalidated')
      and c.output ->> 'status' = 'pending'
    )
    order by d.expires_at, d.id
    for update of d, j, r, c skip locked
    limit p_limit
  loop
    final_status := case
      when decision_row.run_status <> 'running'
        or decision_row.job_status in ('succeeded','dead_letter','cancelled')
        or decision_row.cancel_requested_at is not null
        then 'invalidated'
      else 'expired'
    end;

    if decision_row.status = 'pending' then
      update public.workflow_run_decisions d
      set status = final_status, decided_at = now()
      where d.id = decision_row.id and d.status = 'pending';
      if found then
        prior_audit_flag := pg_catalog.current_setting('aivanta.allow_history_audit_write', true);
        perform pg_catalog.set_config('aivanta.allow_history_audit_write', 'on', true);
        insert into public.audit_events (
          workspace_id, actor_user_id, event_type, resource_type, resource_id, metadata
        ) values (
          decision_row.workspace_id, null,
          'workflow.decision.' || final_status, 'workflow_run_decision', decision_row.id::text,
          pg_catalog.jsonb_build_object(
            'workflow_id', decision_row.workflow_id,
            'workflow_version', decision_row.workflow_version,
            'run_id', decision_row.run_id,
            'job_id', decision_row.job_id,
            'step_id', decision_row.step_id,
            'decision', final_status
          )
        );
        perform pg_catalog.set_config('aivanta.allow_history_audit_write', coalesce(prior_audit_flag, ''), true);
      end if;
    end if;

    update public.execution_checkpoints c
    set output = c.output || pg_catalog.jsonb_build_object(
          'decisionId', decision_row.id,
          'status', final_status,
          'decidedAt', now(),
          'decisionNote', null
        )
    where c.job_id = decision_row.job_id and c.workspace_id = decision_row.workspace_id
      and c.step_id = decision_row.step_id and c.status = 'succeeded'
      and c.output ->> 'decisionId' = decision_row.id::text
      and c.output ->> 'status' = 'pending';

    update public.execution_jobs j
    set available_at = now()
    where j.id = decision_row.job_id and j.workspace_id = decision_row.workspace_id
      and j.status = 'waiting' and final_status = 'expired'
      and j.cancel_requested_at is null;

    affected := affected + 1;
  end loop;

  return affected;
end;
$$;

revoke all on function public.expire_due_workflow_run_decisions(integer) from public, anon, authenticated;
grant execute on function public.expire_due_workflow_run_decisions(integer) to service_role;
