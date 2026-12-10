-- Allow durable workflow AI steps to use Rexnora credits without bypassing
-- the existing reservation / settlement ledger. Only a service-role worker
-- holding the current job lease and a started step can call these wrappers.

create or replace function private.execution_ai_billing_actor(
  p_job_id uuid,
  p_lease_token uuid,
  p_step_id text
)
returns table (workspace_id uuid, actor_user_id uuid)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_actor_user_id uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'worker service role required' using errcode = '42501';
  end if;
  if p_job_id is null or p_lease_token is null
     or p_step_id is null or length(p_step_id) not between 1 and 64 then
    raise exception 'invalid workflow AI billing context' using errcode = '22023';
  end if;

  select job.workspace_id, run.created_by
    into v_workspace_id, v_actor_user_id
    from public.execution_jobs as job
    join public.workflow_runs as run
      on run.id = job.run_id
     and run.workspace_id = job.workspace_id
   where job.id = p_job_id
     and job.status = 'running'
     and job.execution_mode = 'live'
     and job.lease_token = p_lease_token
     and job.lease_until > now()
     and run.status = 'running'
   for update of job;

  if not found then
    raise exception 'workflow AI billing job lease is not active' using errcode = '42501';
  end if;
  if v_actor_user_id is null then
    raise exception 'workflow AI billing actor is unavailable' using errcode = '42501';
  end if;
  if not exists (
    select 1
      from public.execution_checkpoints as checkpoint
     where checkpoint.job_id = p_job_id
       and checkpoint.workspace_id = v_workspace_id
       and checkpoint.step_id = p_step_id
       and checkpoint.status = 'started'
  ) then
    raise exception 'workflow AI billing step is not active' using errcode = '42501';
  end if;

  return query select v_workspace_id, v_actor_user_id;
end;
$$;

revoke all on function private.execution_ai_billing_actor(uuid, uuid, text)
  from public, anon, authenticated, service_role;

create or replace function public.reserve_execution_ai_generation_usage(
  p_job_id uuid,
  p_lease_token uuid,
  p_step_id text,
  p_operation_id uuid,
  p_request_fingerprint text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_actor_user_id uuid;
  v_previous_sub text;
  v_result jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'worker service role required' using errcode = '42501';
  end if;
  select context.workspace_id, context.actor_user_id
    into v_workspace_id, v_actor_user_id
    from private.execution_ai_billing_actor(p_job_id, p_lease_token, p_step_id) as context;

  v_previous_sub := current_setting('request.jwt.claim.sub', true);
  perform set_config('request.jwt.claim.sub', v_actor_user_id::text, true);
  begin
    v_result := public.reserve_ai_generation_usage(
      v_workspace_id, p_operation_id, p_request_fingerprint
    );
  exception when others then
    perform set_config('request.jwt.claim.sub', coalesce(v_previous_sub, ''), true);
    raise;
  end;
  perform set_config('request.jwt.claim.sub', coalesce(v_previous_sub, ''), true);
  return v_result;
end;
$$;

create or replace function public.consume_execution_ai_generation_usage(
  p_job_id uuid,
  p_lease_token uuid,
  p_step_id text,
  p_operation_id uuid,
  p_provider_usage jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_actor_user_id uuid;
  v_previous_sub text;
  v_result jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'worker service role required' using errcode = '42501';
  end if;
  select context.workspace_id, context.actor_user_id
    into v_workspace_id, v_actor_user_id
    from private.execution_ai_billing_actor(p_job_id, p_lease_token, p_step_id) as context;

  v_previous_sub := current_setting('request.jwt.claim.sub', true);
  perform set_config('request.jwt.claim.sub', v_actor_user_id::text, true);
  begin
    v_result := public.consume_ai_generation_usage(
      v_workspace_id, p_operation_id, p_provider_usage
    );
  exception when others then
    perform set_config('request.jwt.claim.sub', coalesce(v_previous_sub, ''), true);
    raise;
  end;
  perform set_config('request.jwt.claim.sub', coalesce(v_previous_sub, ''), true);
  return v_result;
end;
$$;

create or replace function public.release_execution_ai_generation_usage(
  p_job_id uuid,
  p_lease_token uuid,
  p_step_id text,
  p_operation_id uuid,
  p_release_reason text default 'workflow_step_failed',
  p_provider_usage jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_actor_user_id uuid;
  v_previous_sub text;
  v_result jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'worker service role required' using errcode = '42501';
  end if;
  select context.workspace_id, context.actor_user_id
    into v_workspace_id, v_actor_user_id
    from private.execution_ai_billing_actor(p_job_id, p_lease_token, p_step_id) as context;

  v_previous_sub := current_setting('request.jwt.claim.sub', true);
  perform set_config('request.jwt.claim.sub', v_actor_user_id::text, true);
  begin
    v_result := public.release_ai_generation_usage(
      v_workspace_id, p_operation_id, p_release_reason, p_provider_usage
    );
  exception when others then
    perform set_config('request.jwt.claim.sub', coalesce(v_previous_sub, ''), true);
    raise;
  end;
  perform set_config('request.jwt.claim.sub', coalesce(v_previous_sub, ''), true);
  return v_result;
end;
$$;

revoke all on function public.reserve_execution_ai_generation_usage(uuid, uuid, text, uuid, text)
  from public, anon, authenticated;
revoke all on function public.consume_execution_ai_generation_usage(uuid, uuid, text, uuid, jsonb)
  from public, anon, authenticated;
revoke all on function public.release_execution_ai_generation_usage(uuid, uuid, text, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.reserve_execution_ai_generation_usage(uuid, uuid, text, uuid, text)
  to service_role;
grant execute on function public.consume_execution_ai_generation_usage(uuid, uuid, text, uuid, jsonb)
  to service_role;
grant execute on function public.release_execution_ai_generation_usage(uuid, uuid, text, uuid, text, jsonb)
  to service_role;
