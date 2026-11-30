-- Workspace-scoped AI provider controls. Credentials remain deployment secrets.
create table if not exists public.workspace_ai_provider_settings (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  primary_provider text not null default 'gemini'
    check (primary_provider in ('gemini', 'groq', 'cloudflare')),
  auto_fallback_enabled boolean not null default true,
  fallback_order text[] not null default array['groq', 'cloudflare']::text[],
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint workspace_ai_provider_fallback_order_check
    check (
      cardinality(fallback_order) <= 2
      and fallback_order <@ array['gemini', 'groq', 'cloudflare']::text[]
      and not (primary_provider = any(fallback_order))
    )
);

alter table public.workspace_ai_provider_settings enable row level security;
revoke all on public.workspace_ai_provider_settings from public, anon, authenticated;
grant all on public.workspace_ai_provider_settings to service_role;

insert into public.workspace_ai_provider_settings(workspace_id)
select id from public.workspaces
on conflict (workspace_id) do nothing;

create or replace function private.create_workspace_ai_provider_settings()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.workspace_ai_provider_settings(workspace_id)
  values (new.id)
  on conflict (workspace_id) do nothing;
  return new;
end
$$;

revoke all on function private.create_workspace_ai_provider_settings() from public, anon, authenticated;
drop trigger if exists workspaces_create_ai_provider_settings on public.workspaces;
create trigger workspaces_create_ai_provider_settings
after insert on public.workspaces
for each row execute function private.create_workspace_ai_provider_settings();

-- Read-only circuit status for the operations console. Unlike acquire(), this
-- function never takes a half-open probe lease or changes circuit state.
create or replace function public.get_ai_provider_circuit_health()
returns table (
  provider text,
  state text,
  open_until timestamptz,
  last_status_code integer,
  recent_attempts integer,
  recent_failures integer,
  recent_failure_rate numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if coalesce((select auth.jwt() ->> 'role'), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  return query
  select c.provider,
    case
      when c.open_until is not null and c.open_until > clock_timestamp() then 'open'
      when c.open_until is not null then 'half_open'
      else 'closed'
    end,
    c.open_until,
    c.last_status_code,
    c.recent_attempts,
    c.recent_failures,
    c.recent_failure_rate
  from private.ai_provider_circuit_breakers c
  where c.provider in ('gemini', 'groq', 'cloudflare')
  order by c.provider;
end
$$;

revoke all on function public.get_ai_provider_circuit_health() from public, anon, authenticated;
grant execute on function public.get_ai_provider_circuit_health() to service_role;
