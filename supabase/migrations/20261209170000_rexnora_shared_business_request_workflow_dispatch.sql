-- Atomically dispatch Home Services and Private Clinic requests through the shared durable workflow engine.
-- The request and execution remain in the same workspace, and the durable worker queue remains authoritative.

create or replace function public.dispatch_business_request_workflow(
  p_workspace_id uuid,
  p_request_id uuid,
  p_workflow_id uuid,
  p_workflow_version integer,
  p_created_by uuid,
  p_idempotency_key text,
  p_max_attempts integer,
  p_execution_mode text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  request_row public.workspace_business_requests%rowtype;
  workflow_row public.workflows%rowtype;
  previous_run public.workflow_runs%rowtype;
  existing_job public.execution_jobs%rowtype;
  dispatch_result jsonb;
  request_payload jsonb;
  new_run_id uuid;
begin
  if p_workspace_id is null
     or p_request_id is null
     or p_workflow_id is null
     or p_workflow_version is null
     or p_created_by is null
     or p_idempotency_key is null
     or length(p_idempotency_key) not between 1 and 200
     or p_max_attempts is null
     or p_max_attempts not between 1 and 20
     or p_execution_mode is null
     or p_execution_mode not in ('dry_run','live') then
    raise exception using errcode = '22023', message = 'Invalid business request workflow dispatch request';
  end if;

  if not exists (
    select 1 from public.workspaces w
    where w.id = p_workspace_id
      and (
        w.owner_id = p_created_by
        or exists (
          select 1 from public.workspace_members m
          where m.workspace_id = w.id and m.user_id = p_created_by
        )
      )
  ) then
    raise exception using errcode = '42501', message = 'Execution actor is not a workspace member';
  end if;

  -- Serialize dispatches for this exact operational request.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_workspace_id::text || ':business-request:' || p_request_id::text, 0)
  );

  select * into request_row
  from public.workspace_business_requests r
  where r.id = p_request_id and r.workspace_id = p_workspace_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'Business request not found in workspace';
  end if;

  if request_row.industry not in ('home_services','private_clinic') then
    raise exception using errcode = '22023', message = 'This dispatch path supports Home Services and Private Clinic requests';
  end if;

  -- Replays with the same idempotency key return the existing job and cannot
  -- produce a second workflow run or a second external action.
  select * into existing_job
  from public.execution_jobs j
  where j.workspace_id = p_workspace_id and j.idempotency_key = p_idempotency_key;

  if found then
    if existing_job.workflow_id <> p_workflow_id or existing_job.execution_mode <> p_execution_mode then
      raise exception using errcode = '23505', message = 'Idempotency key already used for a different workflow or execution mode';
    end if;
    if existing_job.payload #>> '{input,businessRequest,id}' is distinct from request_row.id::text then
      raise exception using errcode = '23505', message = 'Idempotency key is not bound to this business request';
    end if;

    if request_row.workflow_run_id is not null and request_row.workflow_run_id <> existing_job.run_id then
      raise exception using errcode = '23505', message = 'Business request is linked to a different workflow run';
    end if;

    update public.workspace_business_requests r
    set workflow_run_id = existing_job.run_id
    where r.id = request_row.id and r.workspace_id = p_workspace_id
      and r.workflow_run_id is null;

    return pg_catalog.jsonb_build_object(
      'job_id', existing_job.id,
      'run_id', existing_job.run_id,
      'duplicate', true,
      'business_request_id', request_row.id
    );
  end if;

  if request_row.status not in ('new','needs_review') then
    raise exception using errcode = '23514', message = 'Only new or needs-review requests may start a workflow';
  end if;

  if request_row.workflow_run_id is not null then
    select * into previous_run
    from public.workflow_runs r
    where r.id = request_row.workflow_run_id
      and r.workspace_id = p_workspace_id;

    if not found or previous_run.workflow_id <> p_workflow_id then
      raise exception using errcode = '23505', message = 'Business request is already linked to a different workflow';
    end if;

    if previous_run.mode <> 'dry_run' then
      raise exception using errcode = '23505', message = 'A live workflow has already been dispatched for this business request';
    end if;

    if previous_run.status = 'running' then
      raise exception using errcode = '23505', message = 'The previous dry-run is still running';
    end if;
  end if;

  select * into workflow_row
  from public.workflows w
  where w.id = p_workflow_id
    and w.workspace_id = p_workspace_id
    and w.version = p_workflow_version
    and (
      (p_execution_mode = 'live' and w.status = 'active')
      or (p_execution_mode = 'dry_run' and w.status in ('draft','active'))
    )
  for share;

  if not found then
    raise exception using errcode = '22023',
      message = 'Workflow is not eligible for this execution mode or its version changed';
  end if;

  if workflow_row.definition ->> 'format' is distinct from 'aivanta-registry-v1'
     or jsonb_typeof(workflow_row.definition -> 'steps') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'Home Services workflows must use a registered execution definition';
  end if;

  if jsonb_array_length(workflow_row.definition -> 'steps') < 3
     or jsonb_array_length(workflow_row.definition -> 'steps') > 30
     or workflow_row.definition -> 'steps' -> 0 ->> 'nodeId' is distinct from 'manual'
     or workflow_row.definition -> 'steps' -> 0 ->> 'operationId' is distinct from 'start'
     or workflow_row.definition -> 'steps' -> 0 ->> 'kind' is distinct from 'trigger'
     or workflow_row.definition -> 'steps' -> 1 ->> 'nodeId' is distinct from 'approval'
     or workflow_row.definition -> 'steps' -> 1 ->> 'operationId' is distinct from 'request'
     or workflow_row.definition -> 'steps' -> 1 ->> 'kind' is distinct from 'action'
     or (workflow_row.definition -> 'steps' -> 1) ? 'loop'
     or (
       select count(*) from jsonb_array_elements(workflow_row.definition -> 'steps') as item(step)
       where item.step ->> 'kind' = 'trigger'
     ) <> 1
     or (
       select count(*) from jsonb_array_elements(workflow_row.definition -> 'steps') as item(step)
       where item.step ->> 'nodeId' = 'approval' and item.step ->> 'operationId' = 'request'
     ) <> 1 then
    raise exception using errcode = '22023', message = 'Home Services workflows must start manually and request human approval before any other action';
  end if;

  -- Private Clinics use the same narrow graph for both dry runs and live runs.
  -- The clinic adapter deliberately has no patient-facing or clinical operation.
  if request_row.industry = 'private_clinic' then
    if jsonb_array_length(workflow_row.definition -> 'steps') <> 4
       or workflow_row.definition -> 'steps' -> 0 ->> 'nodeId' is distinct from 'manual'
       or workflow_row.definition -> 'steps' -> 0 ->> 'operationId' is distinct from 'start'
       or workflow_row.definition -> 'steps' -> 1 ->> 'nodeId' is distinct from 'approval'
       or workflow_row.definition -> 'steps' -> 1 ->> 'operationId' is distinct from 'request'
       or workflow_row.definition -> 'steps' -> 2 ->> 'kind' is distinct from 'action'
       or workflow_row.definition -> 'steps' -> 2 ->> 'nodeId' is distinct from 'ai'
       or workflow_row.definition -> 'steps' -> 2 ->> 'operationId' is distinct from 'generate_text'
       or workflow_row.definition -> 'steps' -> 3 ->> 'kind' is distinct from 'action'
       or workflow_row.definition -> 'steps' -> 3 ->> 'nodeId' is distinct from 'slack'
       or workflow_row.definition -> 'steps' -> 3 ->> 'operationId' is distinct from 'send_message'
       or lower(coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'system', '')) not like '%private clinic operations team%'
       or lower(coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'system', '')) not like '%administrative routing only%'
       or lower(coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'system', '')) not like '%do not diagnose%'
       or lower(coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'system', '')) not like '%do not prescribe%'
       or lower(coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'system', '')) not like '%do not triage%'
       or position('{{manual.payload.businessRequest.requestType}}' in coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'prompt', '')) = 0
       or position('{{manual.payload.businessRequest.requestedService}}' in coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'prompt', '')) = 0
       or position('{{manual.payload.businessRequest.preferredAppointmentAt}}' in coalesce(workflow_row.definition -> 'steps' -> 2 -> 'input' ->> 'prompt', '')) = 0
       or lower(coalesce(workflow_row.definition -> 'steps' -> 3 -> 'input' ->> 'message', '')) not like '%clinic request for staff review%'
       or position('{{qualify.text}}' in coalesce(workflow_row.definition -> 'steps' -> 3 -> 'input' ->> 'message', '')) = 0
       or position('No appointment has been booked or confirmed.' in coalesce(workflow_row.definition -> 'steps' -> 3 -> 'input' ->> 'message', '')) = 0
       or exists (
         select 1
         from jsonb_array_elements(workflow_row.definition -> 'steps') as item(step)
         where item.step ? 'loop'
            or coalesce(item.step -> 'input', '{}'::jsonb)::text
              ~* '\\{\\{\\s*manual\\.payload\\.businessRequest\\.(customerName|email|phone|consentText|patientName|patientEmail|patientPhone|clinicalNotes|symptoms|diagnosis|medication|medicalHistory|treatmentRecommendation|id|industry|source|contactPreference|consentStatus|consentAt|urgency|serviceArea|requestSummary|createdAt)\\s*\\}\\}'
       ) then
      raise exception using errcode = '22023',
        message = 'Private Clinic workflows must use the four-step staff-only administrative pilot without patient or clinical fields';
    end if;
  end if;

  -- Live pilot execution is narrower than the generic approval-first contract.
  -- Only the reviewed staff-only sequence is allowed: manual -> approval ->
  -- workspace-routed AI qualification -> internal Slack. This gate is repeated in the API
  -- and here so another service-role caller cannot dispatch a wider workflow.
  if p_execution_mode = 'live' then
    if jsonb_array_length(workflow_row.definition -> 'steps') <> 4
       or workflow_row.definition -> 'steps' -> 0 ->> 'nodeId' is distinct from 'manual'
       or workflow_row.definition -> 'steps' -> 0 ->> 'operationId' is distinct from 'start'
       or workflow_row.definition -> 'steps' -> 1 ->> 'nodeId' is distinct from 'approval'
       or workflow_row.definition -> 'steps' -> 1 ->> 'operationId' is distinct from 'request'
       or workflow_row.definition -> 'steps' -> 2 ->> 'kind' is distinct from 'action'
       or workflow_row.definition -> 'steps' -> 2 ->> 'nodeId' is distinct from 'ai'
       or workflow_row.definition -> 'steps' -> 2 ->> 'operationId' is distinct from 'generate_text'
       or workflow_row.definition -> 'steps' -> 3 ->> 'kind' is distinct from 'action'
       or workflow_row.definition -> 'steps' -> 3 ->> 'nodeId' is distinct from 'slack'
       or workflow_row.definition -> 'steps' -> 3 ->> 'operationId' is distinct from 'send_message'
       or exists (
         select 1
         from jsonb_array_elements(workflow_row.definition -> 'steps') as item(step)
         where (item.step ? 'loop')
            or coalesce(item.step -> 'input', '{}'::jsonb)::text
              ~* '\\{\\{\\s*manual\\.payload\\.businessRequest\\.(customerName|email|phone|consentText|patientName|patientEmail|patientPhone|clinicalNotes|symptoms|diagnosis|medication|medicalHistory|treatmentRecommendation)\\s*\\}\\}'
       ) then
      raise exception using errcode = '22023',
        message = 'Live Home Services dispatch requires the four-step staff-only pilot graph';
    end if;
  end if;

  if request_row.industry = 'private_clinic' then
    -- Administrative-only projection. No patient name, contact details,
    -- consent wording, symptoms, diagnoses, medication or clinical notes
    -- enter the workflow payload, including during a dry run.
    request_payload := pg_catalog.jsonb_build_object(
      'input',
      pg_catalog.jsonb_build_object(
        'businessRequest',
        pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'id', request_row.id,
          'industry', request_row.industry,
          'requestType', request_row.request_type,
          'requestedService', request_row.requested_service,
          'preferredAppointmentAt', coalesce(request_row.preferred_appointment_at::text, ''),
          'createdAt', request_row.created_at
        ))
      )
    );
  else
    request_payload := pg_catalog.jsonb_build_object(
      'input',
      pg_catalog.jsonb_build_object(
        'businessRequest',
        pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'id', request_row.id,
          'industry', request_row.industry,
          'requestType', request_row.request_type,
          'source', request_row.source,
          'customerName', request_row.customer_name,
          'email', request_row.email,
          'phone', request_row.phone,
          'contactPreference', request_row.contact_preference,
          'consentStatus', request_row.consent_status,
          'consentAt', request_row.consent_at,
          'consentText', request_row.consent_text,
          'requestedService', request_row.requested_service,
          'urgency', request_row.urgency,
          'serviceArea', coalesce(request_row.service_area, ''),
          'requestSummary', coalesce(request_row.request_summary, ''),
          'createdAt', request_row.created_at
        ))
      )
    );
  end if;

  dispatch_result := public.dispatch_workflow_execution(
    p_workspace_id,
    p_workflow_id,
    p_workflow_version,
    p_created_by,
    p_idempotency_key,
    request_payload,
    p_max_attempts,
    p_execution_mode
  );

  if dispatch_result is null
     or dispatch_result ->> 'run_id' is null
     or dispatch_result ->> 'job_id' is null then
    raise exception using errcode = 'P0001', message = 'Workflow dispatch did not return a durable job';
  end if;

  new_run_id := (dispatch_result ->> 'run_id')::uuid;

  update public.workspace_business_requests r
  set workflow_run_id = new_run_id
  where r.id = request_row.id
    and r.workspace_id = p_workspace_id
    and (
      r.workflow_run_id is null
      or (
        previous_run.id is not null
        and previous_run.mode = 'dry_run'
        and previous_run.status <> 'running'
        and r.workflow_run_id = previous_run.id
      )
    );

  if not found then
    raise exception using errcode = '23505', message = 'Business request could not be linked to the dispatched workflow run';
  end if;

  return dispatch_result || pg_catalog.jsonb_build_object(
    'business_request_id', request_row.id
  );
end;
$$;

revoke all on function public.dispatch_business_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text)
  from public, anon, authenticated;
grant execute on function public.dispatch_business_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text)
  to service_role;

comment on function public.dispatch_business_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text) is
  'Atomically creates a durable, tenant-scoped business-request workflow run from a saved Home Services or Private Clinic request, requires an approval-first workflow, and links the run to that request.';


-- Backwards-compatible Home Services entry point. All execution is delegated
-- to the single cross-industry dispatcher above and the existing durable queue.
create or replace function public.dispatch_home_services_request_workflow(
  p_workspace_id uuid,
  p_request_id uuid,
  p_workflow_id uuid,
  p_workflow_version integer,
  p_created_by uuid,
  p_idempotency_key text,
  p_max_attempts integer,
  p_execution_mode text
)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select public.dispatch_business_request_workflow(
    p_workspace_id,
    p_request_id,
    p_workflow_id,
    p_workflow_version,
    p_created_by,
    p_idempotency_key,
    p_max_attempts,
    p_execution_mode
  );
$$;

revoke all on function public.dispatch_home_services_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text)
  from public, anon, authenticated;
grant execute on function public.dispatch_home_services_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text)
  to service_role;

comment on function public.dispatch_home_services_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text) is
  'Compatibility entry point for Home Services dispatch; delegates to the canonical shared business-request workflow dispatcher.';
