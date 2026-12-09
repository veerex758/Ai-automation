begin;
select plan(21);

insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,created_at,updated_at) values
 ('aa110000-0000-4000-8000-000000000001','authenticated','authenticated','home-a@example.invalid','',now(),now(),now()),
 ('bb220000-0000-4000-8000-000000000002','authenticated','authenticated','home-b@example.invalid','',now(),now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
 ('aa110000-0000-4000-8000-000000000101','Home Services workspace A','aa110000-0000-4000-8000-000000000001'),
 ('bb220000-0000-4000-8000-000000000202','Home Services workspace B','bb220000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.workspace_members(workspace_id,user_id,role) values
 ('aa110000-0000-4000-8000-000000000101','aa110000-0000-4000-8000-000000000001','owner'),
 ('bb220000-0000-4000-8000-000000000202','bb220000-0000-4000-8000-000000000002','owner')
on conflict (workspace_id,user_id) do nothing;

create temporary table dispatch_workflow_fixtures(
 fixture text primary key,
 workflow_id uuid not null
);
grant all on table pg_temp.dispatch_workflow_fixtures to authenticated;

-- The production path creates an empty workflow and saves its definition
-- through the validated, audited RPC. The test uses that same boundary.
set local role authenticated;
select set_config(
 'request.jwt.claims',
 '{"sub":"aa110000-0000-4000-8000-000000000001","role":"authenticated"}',
 true
);
select set_config('request.jwt.claim.sub','aa110000-0000-4000-8000-000000000001',true);

insert into pg_temp.dispatch_workflow_fixtures(fixture,workflow_id)
select 'approval_first', created.workflow_id
from public.create_workflow_with_definition(
 'aa110000-0000-4000-8000-000000000101',
 'Home Services approval workflow',
 'Approval-first fixture',
 'draft',
 $definition$
 {
  "version":1,
  "nodes":[
   {"id":"manual","type":"trigger","title":"Manual request","description":"A saved Home Services request is dispatched.","settings":{"event":"manual"}},
   {"id":"approval","type":"action","title":"Review dispatch","description":"Human approval is required.","settings":{"provider":"internal","operation":"create_task"}},
   {"id":"qualify","type":"action","title":"Qualify service request","description":"Prepare an internal service qualification.","settings":{"provider":"internal","operation":"create_task"}},
   {"id":"notify","type":"action","title":"Notify staff","description":"Internal staff notification after approval.","settings":{"provider":"slack","operation":"send_message","recipient":"internal","message":"New service request"}}
  ],
  "edges":[
   {"id":"manual_to_approval","source":"manual","target":"approval","label":"next"},
   {"id":"approval_to_qualify","source":"approval","target":"qualify","label":"next"},
   {"id":"qualify_to_notify","source":"qualify","target":"notify","label":"next"}
  ],
  "format":"aivanta-registry-v1",
  "steps":[
   {"id":"manual","nodeId":"manual","operationId":"start","kind":"trigger","input":{}},
   {"id":"approval","nodeId":"approval","operationId":"request","kind":"action","input":{"title":"Review dispatch"}},
   {"id":"qualify","nodeId":"gemini","operationId":"generate_text","kind":"action","input":{"model":"gemini-2.5-flash","prompt":"Qualify the saved Home Services request for staff review. Do not include customer identifiers or make service commitments."}},
   {"id":"notify","nodeId":"slack","operationId":"send_message","kind":"action","input":{"message":"New service request"}}
  ]
 }
 $definition$::jsonb
) as created;

insert into pg_temp.dispatch_workflow_fixtures(fixture,workflow_id)
select 'missing_approval', created.workflow_id
from public.create_workflow_with_definition(
 'aa110000-0000-4000-8000-000000000101',
 'Home Services missing approval',
 'Unsafe fixture',
 'draft',
 $definition$
 {
  "version":1,
  "nodes":[
   {"id":"manual","type":"trigger","title":"Manual request","description":"A saved Home Services request is dispatched.","settings":{"event":"manual"}},
   {"id":"notify","type":"action","title":"Notify staff","description":"Unsafe action without approval.","settings":{"provider":"slack","operation":"send_message","recipient":"internal","message":"Unsafe"}}
  ],
  "edges":[
   {"id":"manual_to_notify","source":"manual","target":"notify","label":"next"}
  ],
  "format":"aivanta-registry-v1",
  "steps":[
   {"id":"manual","nodeId":"manual","operationId":"start","kind":"trigger","input":{}},
   {"id":"notify","nodeId":"slack","operationId":"send_message","kind":"action","input":{"message":"Unsafe"}}
  ]
 }
 $definition$::jsonb
) as created;

reset role;

-- Both workflow fixtures remain drafts for safe-test dispatch assertions.

insert into public.workspace_business_requests(
 id,workspace_id,industry,request_type,source,customer_name,email,phone,
 contact_preference,consent_status,requested_service,urgency,service_area,request_summary,status,created_by
) values
 (
  'aa110000-0000-4000-8000-000000000401','aa110000-0000-4000-8000-000000000101',
  'home_services','service_request','manual','Ada Customer','ada@example.invalid','+2348012345678',
  'email','unknown','plumbing','urgent','Ikeja','Kitchen pipe leak','new',
  'aa110000-0000-4000-8000-000000000001'
 ),
 (
  'aa110000-0000-4000-8000-000000000402','aa110000-0000-4000-8000-000000000101',
  'private_clinic','appointment_request','manual','Clinic Customer','clinic@example.invalid',null,
  'email','unknown','dental',null,null,null,'new',
  'aa110000-0000-4000-8000-000000000001'
 );

select ok(
 has_function_privilege('service_role','public.dispatch_home_services_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text)','EXECUTE')
 and not has_function_privilege('authenticated','public.dispatch_home_services_request_workflow(uuid,uuid,uuid,integer,uuid,text,integer,text)','EXECUTE'),
 'only trusted server code can call the atomic business-request dispatcher'
);
select ok(
 exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and p.proname='dispatch_home_services_request_workflow'
   and p.prosecdef and p.proconfig @> array['search_path=""']),
 'dispatcher is security-definer with an empty search path'
);
select throws_ok(
 $q$select public.dispatch_home_services_request_workflow(
  'bb220000-0000-4000-8000-000000000202','aa110000-0000-4000-8000-000000000401',
  (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),1,'bb220000-0000-4000-8000-000000000002',
  'cross-workspace-key',5,'dry_run'
 )$q$,
 'P0002', null,
 'dispatcher cannot read a request from a different workspace'
);
select throws_ok(
 $$select public.dispatch_home_services_request_workflow(
  'aa110000-0000-4000-8000-000000000101','aa110000-0000-4000-8000-000000000402',
  (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),1,'aa110000-0000-4000-8000-000000000001',
  'clinic-request-key',5,'dry_run'
 )$$,
 '22023', null,
 'Home Services dispatcher rejects clinic requests'
);
select throws_ok(
 $$select public.dispatch_home_services_request_workflow(
  'aa110000-0000-4000-8000-000000000101','aa110000-0000-4000-8000-000000000401',
  (select workflow_id from dispatch_workflow_fixtures where fixture='missing_approval'),1,'aa110000-0000-4000-8000-000000000001',
  'missing-approval-key',5,'dry_run'
 )$$,
 '22023', null,
 'dispatcher rejects workflows that do not request approval immediately after the manual trigger'
);

create temporary table first_dispatch as
select public.dispatch_home_services_request_workflow(
 'aa110000-0000-4000-8000-000000000101',
 'aa110000-0000-4000-8000-000000000401',
 (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),
 1,
 'aa110000-0000-4000-8000-000000000001',
 'home-service-request-dryrun-v1',
 5,
 'dry_run'
) as result;

select is((select result->>'duplicate' from first_dispatch),'false',
 'first request dispatch creates a new durable execution');
select is(
 (select workflow_run_id::text from public.workspace_business_requests
  where id='aa110000-0000-4000-8000-000000000401'),
 (select result->>'run_id' from first_dispatch),
 'request-to-run association is committed with the durable dispatch'
);
select is(
 (select payload #>> '{input,businessRequest,customerName}' from public.execution_jobs
  where id=(select (result->>'job_id')::uuid from first_dispatch)),
 'Ada Customer',
 'workflow payload is built from the persisted customer name'
);
select is(
 (select payload #>> '{input,businessRequest,serviceArea}' from public.execution_jobs
  where id=(select (result->>'job_id')::uuid from first_dispatch)),
 'Ikeja',
 'workflow payload includes the saved service area'
);
select is(
 (select payload #>> '{input,businessRequest,requestSummary}' from public.execution_jobs
  where id=(select (result->>'job_id')::uuid from first_dispatch)),
 'Kitchen pipe leak',
 'workflow payload includes the Home Services request summary'
);
select is(
 (select payload #>> '{input,businessRequest,consentStatus}' from public.execution_jobs
  where id=(select (result->>'job_id')::uuid from first_dispatch)),
 'unknown',
 'workflow receives the actual consent state and cannot infer consent'
);
select is(
 (select status from public.workspace_business_requests
  where id='aa110000-0000-4000-8000-000000000401'),
 'new',
 'dispatch does not mark a request approved or change its operational status'
);
select is(
 (select mode from public.workflow_runs
  where id=(select (result->>'run_id')::uuid from first_dispatch)),
 'dry_run',
 'safe test execution is persisted as dry-run mode'
);
select is(
 (select status from public.workflows
  where id=(select workflow_id from dispatch_workflow_fixtures where fixture='approval_first')),
 'draft',
 'safe Home Services testing leaves the saved workflow inactive'
);
-- Keep the prior dry-run row and run history, but clear the fixture's active
-- run pointer so the next assertion reaches the workflow-status guard rather
-- than the duplicate-in-flight request guard.
update public.workspace_business_requests
set workflow_run_id = null
where id = 'aa110000-0000-4000-8000-000000000401';

select throws_ok(
 $test$select public.dispatch_home_services_request_workflow(
  'aa110000-0000-4000-8000-000000000101',
  'aa110000-0000-4000-8000-000000000401',
  (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),
  1,
  'aa110000-0000-4000-8000-000000000001',
  'home-service-request-live-before-activation',
  1,
  'live'
 )$test$,
 '22023',
 'Workflow is not eligible for this execution mode or its version changed',
 'live dispatch is rejected while the workflow remains a draft'
);

create temporary table duplicate_dispatch as
select public.dispatch_home_services_request_workflow(
 'aa110000-0000-4000-8000-000000000101',
 'aa110000-0000-4000-8000-000000000401',
 (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),
 1,
 'aa110000-0000-4000-8000-000000000001',
 'home-service-request-dryrun-v1',
 5,
 'dry_run'
) as result;

select is((select result->>'duplicate' from duplicate_dispatch),'true',
 'repeated dispatch with the same idempotency key returns the existing run');
select is(
 (select count(*)::integer from public.execution_jobs
  where workspace_id='aa110000-0000-4000-8000-000000000101'
   and idempotency_key='home-service-request-dryrun-v1'),
 1,
 'idempotent request dispatch cannot create a second execution job'
);

-- A malformed/replayed stored job must not be rebound to the same idempotency
-- key if the original request identity has been removed from its payload.
update public.execution_jobs
set payload = jsonb_set(
  payload,
  '{input,businessRequest}',
  (payload #> '{input,businessRequest}') - 'id'
)
where id=(select (result->>'job_id')::uuid from first_dispatch);

select throws_ok(
 $q$select public.dispatch_home_services_request_workflow(
  'aa110000-0000-4000-8000-000000000101',
  'aa110000-0000-4000-8000-000000000401',
  (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),
  1,
  'aa110000-0000-4000-8000-000000000001',
  'home-service-request-dryrun-v1',
  5,
  'dry_run'
 )$q$,
 '23505', null,
 'idempotent replay cannot bind a job whose saved payload lacks the request identity'
);

update public.workflow_runs
set status='succeeded',completed_at=now(),duration_ms=1
where id=(select (result->>'run_id')::uuid from first_dispatch);

-- The fixture is now marked active to verify the live-mode database gate.
-- Application activation remains restricted to the explicit reviewed PATCH route.
update public.workflows
set status='active'
where id=(select workflow_id from dispatch_workflow_fixtures where fixture='approval_first');

create temporary table live_dispatch as
select public.dispatch_home_services_request_workflow(
 'aa110000-0000-4000-8000-000000000101',
 'aa110000-0000-4000-8000-000000000401',
 (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),
 1,
 'aa110000-0000-4000-8000-000000000001',
 'home-service-request-live-v1',
 1,
 'live'
) as result;

select is(
 (select mode from public.workflow_runs
  where id=(select (result->>'run_id')::uuid from live_dispatch)),
 'live',
 'a completed safe dry-run can be followed by a separately keyed live approval-gated run'
);
select is(
 (select workflow_run_id::text from public.workspace_business_requests
  where id='aa110000-0000-4000-8000-000000000401'),
 (select result->>'run_id' from live_dispatch),
 'request links to the latest live workflow run without deleting earlier run history'
);

select throws_ok(
 $$select public.dispatch_home_services_request_workflow(
  'aa110000-0000-4000-8000-000000000101','aa110000-0000-4000-8000-000000000401',
  (select workflow_id from dispatch_workflow_fixtures where fixture='approval_first'),1,'aa110000-0000-4000-8000-000000000001',
  'home-service-request-live-v2',1,'live'
 )$$,
 '23505', null,
 'a business request cannot be independently dispatched to a second live run'
);

select * from finish();

rollback;
