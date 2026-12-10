begin;
select plan(14);

insert into auth.users(id,aud,role,email,encrypted_password,created_at,updated_at) values
  ('ee550000-0000-4000-8000-000000000001','authenticated','authenticated','lifecycle-a@example.invalid','',now(),now()),
  ('ff660000-0000-4000-8000-000000000002','authenticated','authenticated','lifecycle-b@example.invalid','',now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
  ('ee550000-0000-4000-8000-000000000101','Lifecycle Workspace A','ee550000-0000-4000-8000-000000000001'),
  ('ff660000-0000-4000-8000-000000000202','Lifecycle Workspace B','ff660000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.workspace_business_requests(
  id,workspace_id,industry,request_type,source,customer_name,email,
  contact_preference,requested_service,urgency,created_by
) values (
  'ee550000-0000-4000-8000-000000000301',
  'ee550000-0000-4000-8000-000000000101',
  'home_services','inspection_request','manual','Home Request Customer',
  'home-request@example.invalid','email','hvac','standard',
  'ee550000-0000-4000-8000-000000000001'
),(
  'ee550000-0000-4000-8000-000000000302',
  'ee550000-0000-4000-8000-000000000101',
  'private_clinic','appointment_request','manual','Clinic Request Patient',
  'clinic-request@example.invalid','email','dental',null,
  'ee550000-0000-4000-8000-000000000001'
);

select ok(
  exists(select 1 from information_schema.columns where table_schema='public' and table_name='workspace_business_requests' and column_name='assigned_to')
  and exists(select 1 from information_schema.columns where table_schema='public' and table_name='workspace_business_requests' and column_name='follow_up_at')
  and exists(select 1 from information_schema.columns where table_schema='public' and table_name='workspace_business_requests' and column_name='outcome_code'),
  'shared requests have owner, follow-up and bounded outcome fields'
);
select ok(
  exists(select 1 from pg_indexes where schemaname='public' and indexname='workspace_business_requests_assignee_followup_idx'),
  'workspace and owner follow-up index exists'
);
select ok(
  not has_function_privilege('authenticated','public.update_workspace_business_request(uuid,uuid,uuid,jsonb)','EXECUTE'),
  'authenticated users cannot bypass the permission-checked lifecycle API'
);
select ok(
  has_function_privilege('service_role','public.update_workspace_business_request(uuid,uuid,uuid,jsonb)','EXECUTE'),
  'only the trusted server role can invoke the lifecycle writer'
);

set local role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select set_config('request.jwt.claim.role','service_role',true);

select is(
  public.update_workspace_business_request(
    'ee550000-0000-4000-8000-000000000101',
    'ee550000-0000-4000-8000-000000000301',
    'ee550000-0000-4000-8000-000000000001',
    jsonb_build_object(
      'status','needs_review',
      'assignedTo','ee550000-0000-4000-8000-000000000001',
      'followUpAt','2026-12-11T09:00:00+01:00',
      'outcomeCode','inspection_requested'
    )
  )->>'status',
  'needs_review',
  'Home Services request status is updated through the audited lifecycle RPC'
);
select is(
  (select assigned_to from public.workspace_business_requests where id='ee550000-0000-4000-8000-000000000301'),
  'ee550000-0000-4000-8000-000000000001'::uuid,
  'request can be assigned to a member of its own workspace'
);
select is(
  (select follow_up_at from public.workspace_business_requests where id='ee550000-0000-4000-8000-000000000301'),
  '2026-12-11T09:00:00+01:00'::timestamptz,
  'follow-up timestamp is persisted with its timezone'
);
select is(
  (select outcome_code from public.workspace_business_requests where id='ee550000-0000-4000-8000-000000000301'),
  'inspection_requested',
  'Home Services request accepts a valid trade-specific outcome'
);
select is(
  (select count(*)::integer from public.audit_events
   where workspace_id='ee550000-0000-4000-8000-000000000101'
     and event_type='business_request.updated'
     and resource_id='ee550000-0000-4000-8000-000000000301'),
  1,
  'a lifecycle change writes exactly one workspace audit event'
);
select ok(
  not exists(
    select 1 from public.audit_events
    where workspace_id='ee550000-0000-4000-8000-000000000101'
      and event_type='business_request.updated'
      and resource_id='ee550000-0000-4000-8000-000000000301'
      and metadata ?| array['customer_name','email','phone','consent_text','request_summary']
  ),
  'lifecycle audit metadata excludes customer identity, contact and request free text'
);

select throws_ok(
  $q$select public.update_workspace_business_request(
    'ee550000-0000-4000-8000-000000000101',
    'ee550000-0000-4000-8000-000000000302',
    'ee550000-0000-4000-8000-000000000001',
    '{"status":"scheduled"}'::jsonb
  )$q$,
  '22023',
  'Clinic appointment scheduling is not enabled by this pilot',
  'Private Clinic request cannot be marked as scheduled without a verified booking integration'
);
select throws_ok(
  $q$select public.update_workspace_business_request(
    'ee550000-0000-4000-8000-000000000101',
    'ee550000-0000-4000-8000-000000000302',
    'ee550000-0000-4000-8000-000000000001',
    '{"outcomeCode":"service_completed"}'::jsonb
  )$q$,
  '22023',
  'Outcome is not available for this business-request industry',
  'Private Clinic rejects Home Services outcome codes'
);
select throws_ok(
  $q$select public.update_workspace_business_request(
    'ee550000-0000-4000-8000-000000000101',
    'ee550000-0000-4000-8000-000000000301',
    'ee550000-0000-4000-8000-000000000001',
    '{"assignedTo":"ff660000-0000-4000-8000-000000000002"}'::jsonb
  )$q$,
  '42501',
  'Assignee must be a member of this workspace',
  'cross-workspace assignment is rejected'
);

select is(
  public.update_workspace_business_request(
    'ee550000-0000-4000-8000-000000000101',
    'ee550000-0000-4000-8000-000000000302',
    'ee550000-0000-4000-8000-000000000001',
    '{"status":"needs_review","outcomeCode":"appointment_request_received"}'::jsonb
  )->>'outcome_code',
  'appointment_request_received',
  'Private Clinic can record receipt of an appointment request without claiming a booking'
);

reset role;
select * from finish();
rollback;
