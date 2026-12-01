-- Resumable, provider-paced model qualification. Each request claims one run lease
-- and records exactly one sample/recovery result. No parallel provider bursts.
create table if not exists public.ai_provider_qualification_runs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  provider text not null check (provider in ('gemini','groq','cloudflare')),
  model text not null,
  benchmark_version text not null,
  dataset_sha256 text not null,
  status text not null default 'queued' check (status in ('queued','running','completed','failed')),
  next_sample_index integer not null default 0 check (next_sample_index between 0 and 20),
  recovery_count integer not null default 0 check (recovery_count between 0 and 3),
  observations jsonb not null default '[]'::jsonb check (jsonb_typeof(observations) = 'array'),
  recovery_results jsonb not null default '[]'::jsonb check (jsonb_typeof(recovery_results) = 'array'),
  provider_failures jsonb not null default '[]'::jsonb check (jsonb_typeof(provider_failures) = 'array'),
  prompt_budget_measurements jsonb not null default '[]'::jsonb check (jsonb_typeof(prompt_budget_measurements) = 'array'),
  next_allowed_at timestamptz,
  lease_token uuid,
  lease_until timestamptz,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  expires_at timestamptz not null default (now() + interval '24 hours')
);

create index if not exists ai_provider_qualification_runs_workspace_created_idx
  on public.ai_provider_qualification_runs(workspace_id, started_at desc);
create index if not exists ai_provider_qualification_runs_expiry_idx
  on public.ai_provider_qualification_runs(expires_at);

-- A workspace can qualify only one run per provider at a time. This prevents
-- parallel browser tabs from defeating the provider-aware request scheduler.
create unique index if not exists ai_provider_qualification_runs_one_active_provider_idx
  on public.ai_provider_qualification_runs(workspace_id, provider)
  where status in ('queued','running');

alter table public.ai_provider_qualification_runs enable row level security;
revoke all on public.ai_provider_qualification_runs from public, anon, authenticated;
grant all on public.ai_provider_qualification_runs to service_role;

create or replace function public.claim_ai_provider_qualification_run(
  p_run_id uuid,
  p_workspace_id uuid,
  p_lease_seconds integer default 65
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.ai_provider_qualification_runs;
begin
  update public.ai_provider_qualification_runs as r
  set status = 'running',
      lease_token = gen_random_uuid(),
      lease_until = now() + make_interval(secs => least(greatest(coalesce(p_lease_seconds, 65), 15), 120)),
      updated_at = now()
  where r.id = p_run_id
    and r.workspace_id = p_workspace_id
    and r.expires_at > now()
    and r.status in ('queued', 'running')
    and (r.lease_token is null or r.lease_until < now())
  returning r.* into v_row;

  if not found then
    return null;
  end if;
  return to_jsonb(v_row);
end;
$$;

create or replace function public.append_ai_provider_qualification_batch(
  p_run_id uuid,
  p_workspace_id uuid,
  p_lease_token uuid,
  p_expected_sample_index integer,
  p_next_sample_index integer,
  p_recovery_count integer,
  p_observations jsonb,
  p_recovery_results jsonb,
  p_provider_failures jsonb,
  p_prompt_budget_measurements jsonb,
  p_next_allowed_at timestamptz
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_row public.ai_provider_qualification_runs;
begin
  if jsonb_typeof(coalesce(p_observations, '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_recovery_results, '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_provider_failures, '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_prompt_budget_measurements, '[]'::jsonb)) <> 'array'
     or p_next_sample_index < p_expected_sample_index
     or p_next_sample_index > 20
     or p_recovery_count < 0
     or p_recovery_count > 3 then
    raise exception 'invalid qualification batch payload';
  end if;

  update public.ai_provider_qualification_runs as r
  set next_sample_index = p_next_sample_index,
      recovery_count = p_recovery_count,
      observations = r.observations || coalesce(p_observations, '[]'::jsonb),
      recovery_results = r.recovery_results || coalesce(p_recovery_results, '[]'::jsonb),
      provider_failures = r.provider_failures || coalesce(p_provider_failures, '[]'::jsonb),
      prompt_budget_measurements = r.prompt_budget_measurements || coalesce(p_prompt_budget_measurements, '[]'::jsonb),
      next_allowed_at = p_next_allowed_at,
      status = case when p_next_sample_index = 20 and p_recovery_count = 3 then 'completed' else 'queued' end,
      lease_token = null,
      lease_until = null,
      updated_at = now(),
      completed_at = case when p_next_sample_index = 20 and p_recovery_count = 3 then now() else null end
  where r.id = p_run_id
    and r.workspace_id = p_workspace_id
    and r.lease_token = p_lease_token
    and r.status = 'running'
    and r.next_sample_index = p_expected_sample_index
    and p_next_sample_index between r.next_sample_index and r.next_sample_index + 1
    and p_recovery_count between r.recovery_count and r.recovery_count + 1
    and (p_next_sample_index - r.next_sample_index) +
        (p_recovery_count - r.recovery_count) <= 1
    and jsonb_array_length(coalesce(p_observations, '[]'::jsonb)) =
        (p_next_sample_index - r.next_sample_index) +
        (p_recovery_count - r.recovery_count)
    and jsonb_array_length(coalesce(p_recovery_results, '[]'::jsonb)) =
        (p_recovery_count - r.recovery_count)
    and (p_recovery_count = r.recovery_count or r.next_sample_index = 20)
    and r.expires_at > now()
  returning r.* into v_row;

  if not found then
    raise exception 'qualification run lease or cursor conflict';
  end if;
  return to_jsonb(v_row);
end;
$$;

revoke all on function public.claim_ai_provider_qualification_run(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.append_ai_provider_qualification_batch(uuid, uuid, uuid, integer, integer, integer, jsonb, jsonb, jsonb, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.claim_ai_provider_qualification_run(uuid, uuid, integer) to service_role;
grant execute on function public.append_ai_provider_qualification_batch(uuid, uuid, uuid, integer, integer, integer, jsonb, jsonb, jsonb, jsonb, timestamptz) to service_role;
