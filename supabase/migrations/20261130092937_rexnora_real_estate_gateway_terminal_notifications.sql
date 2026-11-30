-- Route real-estate qualification through the managed AI gateway and
-- dispatch exhausted-pipeline alerts using the existing pipeline lease.
-- No new queue, provider registry, credential store or notification system is added.

alter table public.real_estate_leads
  add column if not exists qualification_provider text
    check (qualification_provider in ('gemini','groq','cloudflare')),
  add column if not exists qualification_model varchar(128),
  add column if not exists qualification_fallback_used boolean not null default false,
  add column if not exists terminal_failure_notification_status text not null default 'pending'
    check (terminal_failure_notification_status in ('pending','processing','accepted','failed','blocked')),
  add column if not exists terminal_failure_notification_attempt_count smallint not null default 0
    check (terminal_failure_notification_attempt_count between 0 and 5),
  add column if not exists terminal_failure_notification_next_attempt_at timestamptz not null default now(),
  add column if not exists terminal_failure_notification_error_code varchar(80),
  add column if not exists terminal_failure_notification_accepted_recipient_hashes jsonb not null default '[]'::jsonb
    check (jsonb_typeof(terminal_failure_notification_accepted_recipient_hashes) = 'array'),
  add column if not exists terminal_failure_notified_at timestamptz;

create index if not exists real_estate_leads_terminal_notification_due_idx
  on public.real_estate_leads(terminal_failure_notification_next_attempt_at, created_at)
  where pipeline_status = 'failed'
    and pipeline_attempt_count >= 20
    and terminal_failure_notification_status in ('pending','failed','blocked')
    and terminal_failure_notification_attempt_count < 5;

-- The same queue claim now returns either a normal pipeline attempt or a
-- terminal-notification job. Both use the existing SKIP LOCKED and lease fields.
drop function if exists public.claim_due_real_estate_lead_pipeline(integer,integer,uuid,uuid);

create function public.claim_due_real_estate_lead_pipeline(
  p_limit integer default 10,
  p_lease_seconds integer default 180,
  p_lead_id uuid default null,
  p_workspace_id uuid default null
) returns table(
  lead_id uuid,
  workspace_id uuid,
  lease_token uuid,
  job_type text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_limit < 1 or p_limit > 50 or p_lease_seconds < 30 or p_lease_seconds > 900 then
    raise exception using errcode='22023',message='Invalid real-estate pipeline claim limits';
  end if;

  -- Recover both ordinary pipeline jobs and terminal-alert jobs that died
  -- while leased. A terminal-alert crash never resets the pipeline's exhausted
  -- attempt counter or overwrites the original failure reason.
  update public.real_estate_leads
  set pipeline_status = case when pipeline_attempt_count < 20 then 'pending' else 'failed' end,
      terminal_failure_notification_status = case
        when terminal_failure_notification_status = 'processing' then 'failed'
        when pipeline_attempt_count >= 20 then coalesce(terminal_failure_notification_status, 'pending')
        else terminal_failure_notification_status
      end,
      pipeline_lease_token = null,
      pipeline_lease_until = null,
      pipeline_next_attempt_at = case when pipeline_attempt_count < 20 then now() else pipeline_next_attempt_at end,
      terminal_failure_notification_next_attempt_at = case
        when pipeline_attempt_count >= 20 then now()
        else terminal_failure_notification_next_attempt_at
      end,
      pipeline_last_error_code = case
        when pipeline_attempt_count >= 20 then coalesce(pipeline_last_error_code, 'PIPELINE_WORKER_LEASE_EXPIRED')
        else 'PIPELINE_WORKER_LEASE_EXPIRED'
      end
  where pipeline_status = 'processing'
    and pipeline_lease_until <= now();

  return query
  with due as (
    select
      l.id,
      case when l.pipeline_attempt_count >= 20
        then 'terminal_failure_notification'
        else 'pipeline'
      end as selected_job_type
    from public.real_estate_leads l
    where (
      (
        l.pipeline_status in ('pending','blocked','failed')
        and l.pipeline_attempt_count < 20
        and l.pipeline_next_attempt_at <= now()
      )
      or
      (
        l.pipeline_status = 'failed'
        and l.pipeline_attempt_count >= 20
        and l.terminal_failure_notification_status in ('pending','failed','blocked')
        and l.terminal_failure_notification_next_attempt_at <= now()
        and l.terminal_failure_notification_attempt_count < 5
      )
    )
      and (p_lead_id is null or l.id = p_lead_id)
      and (p_workspace_id is null or l.workspace_id = p_workspace_id)
    order by
      case when l.pipeline_attempt_count >= 20
        then l.terminal_failure_notification_next_attempt_at
        else l.pipeline_next_attempt_at
      end asc,
      l.created_at asc,
      l.id asc
    for update skip locked
    limit p_limit
  ),
  claimed as (
    update public.real_estate_leads l
    set pipeline_status = 'processing',
        pipeline_attempt_count = case
          when due.selected_job_type = 'pipeline' then l.pipeline_attempt_count + 1
          else l.pipeline_attempt_count
        end,
        terminal_failure_notification_status = case
          when due.selected_job_type = 'terminal_failure_notification' then 'processing'
          else l.terminal_failure_notification_status
        end,
        terminal_failure_notification_attempt_count = case
          when due.selected_job_type = 'terminal_failure_notification'
            then l.terminal_failure_notification_attempt_count + 1
          else l.terminal_failure_notification_attempt_count
        end,
        pipeline_lease_token = gen_random_uuid(),
        pipeline_lease_until = now() + make_interval(secs => p_lease_seconds)
    from due
    where l.id = due.id
    returning l.id, l.workspace_id, l.pipeline_lease_token, due.selected_job_type
  )
  select c.id, c.workspace_id, c.pipeline_lease_token, c.selected_job_type
  from claimed c;
end;
$$;

revoke all on function public.claim_due_real_estate_lead_pipeline(integer,integer,uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.claim_due_real_estate_lead_pipeline(integer,integer,uuid,uuid)
  to service_role;
