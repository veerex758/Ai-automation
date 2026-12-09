begin;
select plan(35);

insert into auth.users(id,aud,role,email,encrypted_password,created_at,updated_at) values
  ('cc330000-0000-4000-8000-000000000001','authenticated','authenticated','business-a@example.invalid','',now(),now()),
  ('dd440000-0000-4000-8000-000000000002','authenticated','authenticated','business-b@example.invalid','',now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
  ('cc330000-0000-4000-8000-000000000101','Business A fixture','cc330000-0000-4000-8000-000000000001'),
  ('dd440000-0000-4000-8000-000000000202','Business B fixture','dd440000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.workspace_business_requests(
  id,workspace_id,industry,request_type,source,source_event_id,customer_name,email,
  contact_preference,requested_service,urgency,service_area,request_summary,created_by
) values (
  'cc330000-0000-4000-8000-000000000301',
  'cc330000-0000-4000-8000-000000000101',
  'home_services','service_request','web_form','tenant-a-event-1',
  'Tenant A Customer','a@example.invalid','email','hvac','standard',
  'Central area','Air conditioner inspection requested.',
  'cc330000-0000-4000-8000-000000000001'
),(
  'dd440000-0000-4000-8000-000000000302',
  'dd440000-0000-4000-8000-000000000202',
  'private_clinic','appointment_request','web_form','tenant-b-event-1',
  'Tenant B Customer','b@example.invalid','email','dental',
  null,null,null,'dd440000-0000-4000-8000-000000000002'
);

select ok(
  (select relrowsecurity from pg_class where oid='public.workspace_business_requests'::regclass),
  'business request table has row-level security enabled'
);
select ok(not has_table_privilege('anon','public.workspace_business_requests','SELECT'),
  'anonymous users cannot read business requests');
select ok(not has_table_privilege('authenticated','public.workspace_business_requests','DELETE'),
  'workspace users cannot directly delete business requests');
select ok(not has_table_privilege('authenticated','public.workspace_business_requests','TRUNCATE'),
  'workspace users cannot truncate business requests');

select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','appointment_request','Clinic Patient','patient@example.invalid','Patient symptoms')$q$,
  '23514', null, 'clinic request categories reject free-text clinical content'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,request_summary)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','appointment_request','Clinic Patient','patient@example.invalid','dental','Free text is not permitted')$q$,
  '23514', null, 'clinic records cannot store free-text request summaries'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,urgency)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','appointment_request','Clinic Patient','patient@example.invalid','dental','urgent')$q$,
  '23514', null, 'clinic requests cannot store a Home Services urgency signal'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,urgency)
     values ('cc330000-0000-4000-8000-000000000101','home_services','service_request','Home Customer','home@example.invalid','hvac','unbounded')$q$,
  '23514', null, 'Home Services urgency is restricted to the controlled enum'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,urgency)
     values ('cc330000-0000-4000-8000-000000000101','home_services','service_request','Home Customer','home@example.invalid','hvac',null)$q$,
  '23514', null, 'Home Services requests require an explicit or defaulted urgency value'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,service_area)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','appointment_request','Clinic Patient','patient@example.invalid','dental','Area 1')$q$,
  '23514', null, 'clinic records cannot store Home Services location fields'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,preferred_appointment_at)
     values ('cc330000-0000-4000-8000-000000000101','home_services','inspection_request','Home Customer','home@example.invalid','hvac',now())$q$,
  '23514', null, 'Home Services records cannot store clinic appointment preferences'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','estimate_request','Clinic Patient','patient@example.invalid','dental')$q$,
  '23514', null, 'clinic request types are restricted to appointment or callback requests'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service)
     values ('cc330000-0000-4000-8000-000000000101','home_services','appointment_request','Home Customer','home@example.invalid','hvac')$q$,
  '23514', null, 'Home Services cannot use clinic appointment request types'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,requested_service)
     values ('cc330000-0000-4000-8000-000000000101','home_services','callback_request','Home Customer','hvac')$q$,
  '23514', null, 'each request must provide an email address or phone number'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,contact_preference)
     values ('cc330000-0000-4000-8000-000000000101','home_services','callback_request','Home Customer','home@example.invalid','hvac','whatsapp')$q$,
  '23514', null, 'contact preference must have the matching email or phone channel'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,preferred_appointment_at)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','callback_request','Clinic Patient','clinic@example.invalid','dental',now())$q$,
  '23514', null, 'only clinic appointment requests can carry a preferred time'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,consent_status,consent_at)
     values ('cc330000-0000-4000-8000-000000000101','home_services','callback_request','Home Customer','home@example.invalid','hvac','unknown',now())$q$,
  '23514', null, 'unknown consent cannot claim a consent timestamp'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,consent_status,consent_at)
     values ('cc330000-0000-4000-8000-000000000101','home_services','callback_request','Home Customer','home@example.invalid','hvac','granted',now())$q$,
  '23514', null, 'granted consent requires the exact consent wording'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,source,source_event_id,customer_name,email,requested_service,urgency)
     values ('cc330000-0000-4000-8000-000000000101','home_services','service_request','web_form','tenant-a-event-1','Duplicate Customer','duplicate@example.invalid','hvac','standard')$q$,
  '23505', null, 'the same source event cannot create duplicate requests in one workspace'
);

select ok(
  not has_table_privilege('authenticated','public.workspace_business_requests','SELECT')
  and not has_table_privilege('authenticated','public.workspace_business_requests','INSERT'),
  'authenticated clients cannot bypass API-level operations permissions'
);
select ok(
  not has_column_privilege('authenticated','public.workspace_business_requests','status','INSERT')
  and not has_column_privilege('authenticated','public.workspace_business_requests','workflow_run_id','INSERT')
  and not has_column_privilege('authenticated','public.workspace_business_requests','created_at','INSERT')
  and not has_column_privilege('authenticated','public.workspace_business_requests','updated_at','INSERT'),
  'authenticated clients cannot set status, run links or timestamps'
);
select ok(
  not has_table_privilege('authenticated','public.workspace_business_requests','UPDATE')
  and not has_table_privilege('authenticated','public.workspace_business_requests','DELETE'),
  'authenticated clients cannot directly alter or delete business requests'
);
select ok(
  has_table_privilege('service_role','public.workspace_business_requests','SELECT')
  and has_table_privilege('service_role','public.workspace_business_requests','INSERT'),
  'trusted server-side processing can access business requests after API authorization'
);
select ok(
  exists(select 1 from pg_indexes where schemaname='public' and indexname='workspace_business_requests_source_event_uidx'),
  'source event idempotency index exists'
);

select ok(
  exists(select 1 from pg_constraint where conname='workspace_business_requests_run_workspace_fk'),
  'a workflow run can only be linked from the same workspace'
);
select ok(
  exists(select 1 from pg_trigger where tgname='workspace_business_requests_set_updated_at' and not tgisinternal),
  'request updates maintain the updated_at timestamp'
);

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"cc330000-0000-4000-8000-000000000001","role":"authenticated"}',true);

-- A workspace member without the application operations permission cannot
-- bypass the permission-checked API by querying Supabase directly.
select throws_ok(
  $q$select * from public.workspace_business_requests where id='cc330000-0000-4000-8000-000000000301'$q$,
  '42501', null, 'Tenant A cannot read even its own requests through direct table access'
);
select throws_ok(
  $q$select * from public.workspace_business_requests where id='dd440000-0000-4000-8000-000000000302'$q$,
  '42501', null, 'Tenant A cannot read Tenant B requests through direct table access'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,created_by)
     values ('cc330000-0000-4000-8000-000000000101','home_services','callback_request','Direct Insert A','direct-a@example.invalid','hvac','cc330000-0000-4000-8000-000000000001')$q$,
  '42501', null, 'Tenant A cannot insert requests outside the permission-checked API'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,created_by)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','appointment_request','Direct Insert B','direct-b@example.invalid','dental','cc330000-0000-4000-8000-000000000001')$q$,
  '42501', null, 'Tenant A cannot insert into Tenant B even with a known workspace ID'
);

select set_config('request.jwt.claims','{"sub":"dd440000-0000-4000-8000-000000000002","role":"authenticated"}',true);
select throws_ok(
  $q$select * from public.workspace_business_requests where id='dd440000-0000-4000-8000-000000000302'$q$,
  '42501', null, 'Tenant B cannot bypass the operations permission check for its own requests'
);
select throws_ok(
  $q$select * from public.workspace_business_requests where id='cc330000-0000-4000-8000-000000000301'$q$,
  '42501', null, 'Tenant B cannot read Tenant A requests through direct table access'
);
select throws_ok(
  $q$insert into public.workspace_business_requests(workspace_id,industry,request_type,customer_name,email,requested_service,created_by)
     values ('dd440000-0000-4000-8000-000000000202','private_clinic','appointment_request','Direct Insert B2','direct-b2@example.invalid','dental','dd440000-0000-4000-8000-000000000002')$q$,
  '42501', null, 'Tenant B cannot create requests by bypassing the permission-checked API'
);

reset role;
select is((select count(*)::integer from public.workspace_business_requests where workspace_id='cc330000-0000-4000-8000-000000000101'),1,
  'Tenant A data remains isolated by explicit workspace query scope');
select is((select count(*)::integer from public.workspace_business_requests where workspace_id='dd440000-0000-4000-8000-000000000202'),1,
  'Tenant B data remains isolated by explicit workspace query scope');

select * from finish();
rollback;
