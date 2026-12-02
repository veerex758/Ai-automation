-- Create a workflow and persist its first validated definition as one transaction.
-- If definition validation, version history or audit insertion fails, PostgreSQL
-- rolls back this function call, including the initial workflow row.

create or replace function public.create_workflow_with_definition(
  p_workspace_id uuid,
  p_name text,
  p_description text,
  p_status text,
  p_definition jsonb
)
returns table (
  workflow_id uuid,
  saved_version integer,
  workflow_name text,
  workflow_description text,
  workflow_status text,
  workflow_updated_at timestamptz,
  workflow_definition jsonb
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  inserted_workflow_id uuid;
  inserted_version integer;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if p_workspace_id is null or not private.is_workspace_member(p_workspace_id) then
    raise exception 'Workspace not found or access denied' using errcode = 'P0002';
  end if;

  if p_name is null or pg_catalog.char_length(pg_catalog.btrim(p_name)) < 1
     or pg_catalog.char_length(pg_catalog.btrim(p_name)) > 80 then
    raise exception 'Workflow names must be between 1 and 80 characters' using errcode = '22023';
  end if;

  if pg_catalog.char_length(pg_catalog.btrim(coalesce(p_description, ''))) > 500 then
    raise exception 'Workflow descriptions cannot exceed 500 characters' using errcode = '22023';
  end if;

  if p_status is null or p_status not in ('draft', 'active', 'paused', 'archived') then
    raise exception 'Choose a supported workflow status' using errcode = '22023';
  end if;

  if p_definition is null or pg_catalog.jsonb_typeof(p_definition) <> 'object' then
    raise exception 'A validated workflow definition is required' using errcode = '22023';
  end if;

  -- A Playbook must never be created active through this endpoint or RPC.
  -- Activation remains a separate exact-version approval flow.
  if p_definition ? 'playbook' and p_status <> 'draft' then
    raise exception 'New Playbooks must be saved as inactive drafts' using errcode = '22023';
  end if;

  insert into public.workflows (
    workspace_id,
    name,
    description,
    status,
    created_by
  )
  values (
    p_workspace_id,
    pg_catalog.btrim(p_name),
    pg_catalog.btrim(coalesce(p_description, '')),
    p_status,
    auth.uid()
  )
  returning id into inserted_workflow_id;

  -- This is deliberately inside the same function/transaction as INSERT.
  -- Do not catch this exception: propagating it rolls back the row above.
  select saved.saved_version
    into inserted_version
    from public.save_workflow_definition(inserted_workflow_id, p_definition) as saved
   where saved.saved_workflow_id = inserted_workflow_id;

  if inserted_version is null then
    raise exception 'The database did not confirm the workflow definition save' using errcode = 'P0001';
  end if;

  return query
    select
      wf.id,
      wf.version,
      wf.name::text,
      wf.description::text,
      wf.status::text,
      wf.updated_at,
      wf.definition
    from public.workflows as wf
   where wf.id = inserted_workflow_id;
end;
$$;

revoke all on function public.create_workflow_with_definition(uuid, text, text, text, jsonb) from public, anon;
grant execute on function public.create_workflow_with_definition(uuid, text, text, text, jsonb) to authenticated;
