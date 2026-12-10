-- Add a bounded operational lifecycle for the shared Home Services and Private Clinic request inbox.
-- Business-request edits are made only through a permission-checked server route and this service-only RPC.
alter table public.workspace_business_requests
  add column if not exists assigned_to uuid references auth.users(id) on delete set null,
  add column if not exists follow_up_at timestamptz,
  add column if not exists outcome_code text;

-- The permission-checked server route reads only workspace-scoped lifecycle metadata.
grant select on public.audit_events to service_role;

alter table public.workspace_business_requests
  drop constraint if exists workspace_business_requests_outcome_industry;
alter table public.workspace_business_requests
  add constraint workspace_business_requests_outcome_industry check (
    outcome_code is null
    or (
      industry = 'home_services'
      and outcome_code in (
        'callback_scheduled',
        'estimate_requested',
        'inspection_requested',
        'service_scheduled',
        'service_completed',
        'not_proceeded',
        'unreachable',
        'declined',
        'cancelled'
      )
    )
    or (
      industry = 'private_clinic'
      and outcome_code in (
        'appointment_request_received',
        'staff_follow_up_required',
        'not_proceeded',
        'unreachable',
        'declined',
        'cancelled'
      )
    )
  );

create index if not exists workspace_business_requests_assignee_followup_idx
  on public.workspace_business_requests(workspace_id, assigned_to, follow_up_at)
  where assigned_to is not null or follow_up_at is not null;

comment on column public.workspace_business_requests.assigned_to is
  'Workspace member responsible for operational follow-up; assignment does not authorize external actions.';
comment on column public.workspace_business_requests.follow_up_at is
  'Staff-entered follow-up reminder time; no message or workflow is automatically scheduled.';
comment on column public.workspace_business_requests.outcome_code is
  'Controlled operator-recorded outcome. Clinic outcomes deliberately exclude appointment booking or clinical decisions.';

create or replace function public.update_workspace_business_request(
  p_workspace_id uuid,
  p_request_id uuid,
  p_actor_user_id uuid,
  p_changes jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.workspace_business_requests%rowtype;
  updated_row public.workspace_business_requests%rowtype;
  v_status text;
  v_assigned_to uuid;
  v_follow_up_at timestamptz;
  v_outcome_code text;
  v_previous_audit_flag text;
  v_changed_fields text[] := array[]::text[];
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Business request update requires the server service role' using errcode = '42501';
  end if;

  if p_workspace_id is null or p_request_id is null or p_actor_user_id is null
     or p_changes is null or jsonb_typeof(p_changes) <> 'object'
     or p_changes = '{}'::jsonb then
    raise exception 'Invalid business request update' using errcode = '22023';
  end if;

  if exists (
    select 1
    from jsonb_object_keys(p_changes) as change_key(key)
    where change_key.key not in ('status','assignedTo','followUpAt','outcomeCode')
  ) then
    raise exception 'Unsupported business request update field' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.workspaces as workspace
    where workspace.id = p_workspace_id
      and (
        workspace.owner_id = p_actor_user_id
        or exists (
          select 1 from public.workspace_members as member
          where member.workspace_id = workspace.id
            and member.user_id = p_actor_user_id
        )
      )
  ) then
    raise exception 'Business request actor is not a member of this workspace' using errcode = '42501';
  end if;

  select * into request_row
  from public.workspace_business_requests as request
  where request.id = p_request_id
    and request.workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception 'Business request not found in this workspace' using errcode = 'P0002';
  end if;

  v_status := request_row.status;
  v_assigned_to := request_row.assigned_to;
  v_follow_up_at := request_row.follow_up_at;
  v_outcome_code := request_row.outcome_code;

  if p_changes ? 'status' then
    if jsonb_typeof(p_changes->'status') <> 'string'
       or p_changes->>'status' not in ('new','needs_review','approved','scheduled','in_progress','completed','cancelled','closed') then
      raise exception 'Unsupported business request status' using errcode = '22023';
    end if;
    v_status := p_changes->>'status';
  end if;

  if p_changes ? 'assignedTo' then
    if jsonb_typeof(p_changes->'assignedTo') = 'null' then
      v_assigned_to := null;
    elsif jsonb_typeof(p_changes->'assignedTo') = 'string'
       and p_changes->>'assignedTo' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
      v_assigned_to := (p_changes->>'assignedTo')::uuid;
    else
      raise exception 'Invalid workspace assignee' using errcode = '22023';
    end if;

    if v_assigned_to is not null and not exists (
      select 1 from public.workspaces as workspace
      where workspace.id = p_workspace_id
        and (
          workspace.owner_id = v_assigned_to
          or exists (
            select 1 from public.workspace_members as member
            where member.workspace_id = workspace.id
              and member.user_id = v_assigned_to
          )
        )
    ) then
      raise exception 'Assignee must be a member of this workspace' using errcode = '42501';
    end if;
  end if;

  if p_changes ? 'followUpAt' then
    if jsonb_typeof(p_changes->'followUpAt') = 'null' then
      v_follow_up_at := null;
    elsif jsonb_typeof(p_changes->'followUpAt') = 'string' then
      begin
        v_follow_up_at := (p_changes->>'followUpAt')::timestamptz;
      exception when others then
        raise exception 'Invalid follow-up timestamp' using errcode = '22023';
      end;
    else
      raise exception 'Invalid follow-up timestamp' using errcode = '22023';
    end if;
  end if;

  if p_changes ? 'outcomeCode' then
    if jsonb_typeof(p_changes->'outcomeCode') = 'null' then
      v_outcome_code := null;
    elsif jsonb_typeof(p_changes->'outcomeCode') = 'string' then
      v_outcome_code := p_changes->>'outcomeCode';
    else
      raise exception 'Invalid business request outcome' using errcode = '22023';
    end if;
  end if;

  if v_outcome_code is not null and not (
    (request_row.industry = 'home_services' and v_outcome_code in (
      'callback_scheduled','estimate_requested','inspection_requested',
      'service_scheduled','service_completed','not_proceeded','unreachable','declined','cancelled'
    ))
    or
    (request_row.industry = 'private_clinic' and v_outcome_code in (
      'appointment_request_received','staff_follow_up_required',
      'not_proceeded','unreachable','declined','cancelled'
    ))
  ) then
    raise exception 'Outcome is not available for this business-request industry' using errcode = '22023';
  end if;

  if p_changes ? 'status' and request_row.industry = 'private_clinic' and v_status = 'scheduled' then
    raise exception 'Clinic appointment scheduling is not enabled by this pilot' using errcode = '22023';
  end if;

  update public.workspace_business_requests as request
  set status = v_status,
      assigned_to = v_assigned_to,
      follow_up_at = v_follow_up_at,
      outcome_code = v_outcome_code
  where request.id = p_request_id
    and request.workspace_id = p_workspace_id
  returning * into updated_row;

  if row(updated_row.status,updated_row.assigned_to,updated_row.follow_up_at,updated_row.outcome_code)
     is distinct from
     row(request_row.status,request_row.assigned_to,request_row.follow_up_at,request_row.outcome_code) then
    if updated_row.status is distinct from request_row.status then
      v_changed_fields := array_append(v_changed_fields, 'status');
    end if;
    if updated_row.assigned_to is distinct from request_row.assigned_to then
      v_changed_fields := array_append(v_changed_fields, 'assigned_to');
    end if;
    if updated_row.follow_up_at is distinct from request_row.follow_up_at then
      v_changed_fields := array_append(v_changed_fields, 'follow_up_at');
    end if;
    if updated_row.outcome_code is distinct from request_row.outcome_code then
      v_changed_fields := array_append(v_changed_fields, 'outcome_code');
    end if;

    v_previous_audit_flag := pg_catalog.current_setting('aivanta.allow_history_audit_write', true);
    perform pg_catalog.set_config('aivanta.allow_history_audit_write', 'on', true);
    insert into public.audit_events(
      workspace_id,actor_user_id,event_type,resource_type,resource_id,metadata
    ) values (
      p_workspace_id,p_actor_user_id,'business_request.updated',
      'workspace_business_request',p_request_id::text,
      pg_catalog.jsonb_build_object(
        'changed_fields',to_jsonb(v_changed_fields),
        'before',pg_catalog.jsonb_build_object(
          'status',request_row.status,
          'assigned_to',request_row.assigned_to,
          'follow_up_at',request_row.follow_up_at,
          'outcome_code',request_row.outcome_code
        ),
        'after',pg_catalog.jsonb_build_object(
          'status',updated_row.status,
          'assigned_to',updated_row.assigned_to,
          'follow_up_at',updated_row.follow_up_at,
          'outcome_code',updated_row.outcome_code
        )
      )
    );
    perform pg_catalog.set_config('aivanta.allow_history_audit_write',coalesce(v_previous_audit_flag,''),true);
  end if;

  return pg_catalog.jsonb_build_object(
    'id',updated_row.id,
    'status',updated_row.status,
    'assigned_to',updated_row.assigned_to,
    'follow_up_at',updated_row.follow_up_at,
    'outcome_code',updated_row.outcome_code,
    'updated_at',updated_row.updated_at
  );
end;
$$;

revoke all on function public.update_workspace_business_request(uuid,uuid,uuid,jsonb)
  from public,anon,authenticated;
grant execute on function public.update_workspace_business_request(uuid,uuid,uuid,jsonb)
  to service_role;
