begin;
select plan(36);

insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,created_at,updated_at) values
 ('ee550000-0000-4000-8000-000000000001','authenticated','authenticated','decision-a@example.invalid','',now(),now(),now()),
 ('ff660000-0000-4000-8000-000000000002','authenticated','authenticated','decision-b@example.invalid','',now(),now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
 ('ee550000-0000-4000-8000-000000000101','Decision tenant A','ee550000-0000-4000-8000-000000000001'),
 ('ff660000-0000-4000-8000-000000000202','Decision tenant B','ff660000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.workflows(id,workspace_id,name,description,definition,status,version,created_by) values
 (
  'ee550000-0000-4000-8000-000000000301',
  'ee550000-0000-4000-8000-000000000101',
  'Tenant A approval workflow','Approval fixture','{}'::jsonb,'active',1,
  'ee550000-0000-4000-8000-000000000001'
 ),
 (
  'ff660000-0000-4000-8000-000000000302',
  'ff660000-0000-4000-8000-000000000202',
  'Tenant B approval workflow','Approval fixture','{}'::jsonb,'active',1,
  'ff660000-0000-4000-8000-000000000002'
)
on conflict (id) do nothing;

insert into public.workflow_runs(
 id,workspace_id,workflow_id,workflow_version,mode,status,idempotency_key,created_by,started_at,completed_at,duration_ms
) values
 ('ee550000-0000-4000-8000-000000000401','ee550000-0000-4000-8000-000000000101','ee550000-0000-4000-8000-000000000301',1,'live','running','decision-run-a1','ee550000-0000-4000-8000-000000000001',now(),null,0),
 ('ee550000-0000-4000-8000-000000000402','ee550000-0000-4000-8000-000000000101','ee550000-0000-4000-8000-000000000301',1,'live','running','decision-run-a2','ee550000-0000-4000-8000-000000000001',now(),null,0),
 ('ee550000-0000-4000-8000-000000000403','ee550000-0000-4000-8000-000000000101','ee550000-0000-4000-8000-000000000301',1,'live','running','decision-run-a3','ee550000-0000-4000-8000-000000000001',now(),null,0),
 ('ff660000-0000-4000-8000-000000000404','ff660000-0000-4000-8000-000000000202','ff660000-0000-4000-8000-000000000302',1,'live','running','decision-run-b1','ff660000-0000-4000-8000-000000000002',now(),null,0)
on conflict (id) do nothing;

insert into public.execution_jobs(
 id,workspace_id,workflow_id,run_id,workflow_version,workflow_definition,
 job_type,idempotency_key,status,payload,attempts,max_attempts,available_at,
 lease_token,lease_until,worker_id,execution_mode
) values
 (
  'ee550000-0000-4000-8000-000000000501','ee550000-0000-4000-8000-000000000101','ee550000-0000-4000-8000-000000000301','ee550000-0000-4000-8000-000000000401',1,
  '{"steps":[{"id":"decision_gate","nodeId":"approval","operationId":"request","kind":"action"}]}'::jsonb,
  'workflow_execution','decision-job-a1','running','{}'::jsonb,1,5,now(),
  'ee550000-0000-4000-8000-000000000601',now()+interval '5 minutes','decision-test-worker','live'
 ),
 (
  'ee550000-0000-4000-8000-000000000502','ee550000-0000-4000-8000-000000000101','ee550000-0000-4000-8000-000000000301','ee550000-0000-4000-8000-000000000402',1,
  '{"steps":[{"id":"decision_gate","nodeId":"approval","operationId":"request","kind":"action"}]}'::jsonb,
  'workflow_execution','decision-job-a2','running','{}'::jsonb,1,5,now(),
  'ee550000-0000-4000-8000-000000000602',now()+interval '5 minutes','decision-test-worker','live'
 ),
 (
  'ee550000-0000-4000-8000-000000000503','ee550000-0000-4000-8000-000000000101','ee550000-0000-4000-8000-000000000301','ee550000-0000-4000-8000-000000000403',1,
  '{"steps":[{"id":"decision_gate","nodeId":"approval","operationId":"request","kind":"action"}]}'::jsonb,
  'workflow_execution','decision-job-a3','running','{}'::jsonb,1,5,now(),
  'ee550000-0000-4000-8000-000000000603',now()+interval '5 minutes','decision-test-worker','live'
 ),
 (
  'ff660000-0000-4000-8000-000000000504','ff660000-0000-4000-8000-000000000202','ff660000-0000-4000-8000-000000000302','ff660000-0000-4000-8000-000000000404',1,
  '{"steps":[{"id":"decision_gate","nodeId":"approval","operationId":"request","kind":"action"}]}'::jsonb,
  'workflow_execution','decision-job-b1','running','{}'::jsonb,1,5,now(),
  'ff660000-0000-4000-8000-000000000604',now()+interval '5 minutes','decision-test-worker','live'
 );

select ok(
 (select relrowsecurity from pg_class where oid='public.workflow_run_decisions'::regclass),
 'run decision table has row-level security enabled'
);
select ok(
 not has_table_privilege('authenticated','public.workflow_run_decisions','SELECT')
 and not has_table_privilege('authenticated','public.workflow_run_decisions','INSERT'),
 'authenticated clients cannot bypass the workspace permission-checked API'
);
select ok(
 not has_table_privilege('service_role','public.workflow_run_decisions','INSERT')
 and not has_table_privilege('service_role','public.workflow_run_decisions','UPDATE')
 and not has_table_privilege('service_role','public.workflow_run_decisions','DELETE'),
 'service-role API clients can list decisions but cannot mutate them outside guarded RPCs'
);
select ok(
 has_table_privilege('service_role','public.workflow_run_decisions','SELECT'),
 'trusted server-side inbox reads use the service role after permission checks'
);
select ok(
 not has_function_privilege('authenticated','public.create_workflow_run_decision(uuid,uuid,text,text,text,integer)','EXECUTE'),
 'authenticated users cannot create worker-owned decisions directly'
);
select ok(
 not has_function_privilege('authenticated','public.resolve_workflow_run_decision(uuid,uuid,text,text)','EXECUTE'),
 'authenticated users cannot resolve decisions without the permission-checked API'
);
select ok(
 not has_function_privilege('authenticated','public.expire_due_workflow_run_decisions(integer)','EXECUTE')
 and has_function_privilege('service_role','public.expire_due_workflow_run_decisions(integer)','EXECUTE'),
 'only the trusted worker can expire pending decisions'
);
select ok(
 has_function_privilege('service_role','public.create_workflow_run_decision(uuid,uuid,text,text,text,integer)','EXECUTE')
 and has_function_privilege('service_role','public.resolve_workflow_run_decision(uuid,uuid,text,text)','EXECUTE'),
 'trusted worker and API service roles can invoke the guarded decision RPCs'
);
select ok(
 exists(select 1 from pg_constraint where conname='workflow_run_decisions_run_scope_fk')
 and exists(select 1 from pg_constraint where conname='workflow_run_decisions_job_scope_fk'),
 'decision rows are constrained to the same workspace, workflow, run, version and job'
);
select ok(
 exists(select 1 from pg_indexes where schemaname='public' and indexname='workflow_run_decisions_expiry_idx'),
 'pending decisions have an indexed expiry scan'
);

select ok(
 exists(select 1 from pg_indexes where schemaname='public' and indexname='workflow_run_decisions_requested_by_idx')
 and exists(select 1 from pg_indexes where schemaname='public' and indexname='workflow_run_decisions_decided_by_idx')
 and exists(select 1 from pg_indexes where schemaname='public' and indexname='workflow_run_decisions_run_scope_fk_idx')
 and exists(select 1 from pg_indexes where schemaname='public' and indexname='workflow_run_decisions_job_scope_fk_idx'),
 'decision actor and composite tenant foreign keys have supporting indexes'
);

select throws_ok(
 $q$select * from public.create_workflow_run_decision(
   'ee550000-0000-4000-8000-000000000501',
   'ee550000-0000-4000-8000-000000000699',
   'decision_gate','Approve dispatch',null,600
 )$q$,
 'P0002', null,
 'decision creation requires the current live execution lease'
);

create temporary table decision_fixtures(
 fixture text primary key,
 decision_id uuid not null,
 decision_status text not null,
 expires_at timestamptz not null
);

insert into decision_fixtures
select 'approve',decision_id,decision_status,expires_at
from public.create_workflow_run_decision(
 'ee550000-0000-4000-8000-000000000501',
 'ee550000-0000-4000-8000-000000000601',
 'decision_gate','Approve service dispatch','Review scope and customer consent',600
);
insert into decision_fixtures
select 'expire',decision_id,decision_status,expires_at
from public.create_workflow_run_decision(
 'ee550000-0000-4000-8000-000000000502',
 'ee550000-0000-4000-8000-000000000602',
 'decision_gate','Review service request',null,600
);
insert into decision_fixtures
select 'cancel',decision_id,decision_status,expires_at
from public.create_workflow_run_decision(
 'ee550000-0000-4000-8000-000000000503',
 'ee550000-0000-4000-8000-000000000603',
 'decision_gate','Review cancelled workflow',null,600
);
insert into decision_fixtures
select 'reject',decision_id,decision_status,expires_at
from public.create_workflow_run_decision(
 'ff660000-0000-4000-8000-000000000504',
 'ff660000-0000-4000-8000-000000000604',
 'decision_gate','Review clinic administrative request',null,600
);

select is((select count(*)::integer from decision_fixtures),4,
 'one decision is recorded for each matching tenant-bound workflow gate');
select is(
 (select count(*)::integer
  from public.create_workflow_run_decision(
   'ee550000-0000-4000-8000-000000000501',
   'ee550000-0000-4000-8000-000000000601',
   'decision_gate','Approve service dispatch','Review scope and customer consent',600
  ) repeated
  join decision_fixtures existing on existing.fixture='approve' and existing.decision_id=repeated.decision_id),
 1,
 'retrying decision creation for the same job and step returns the existing decision');
select is(
 (select count(*)::integer from public.audit_events
  where event_type='workflow.decision.requested'
   and resource_type='workflow_run_decision'),
 4,
 'each new decision emits one workspace audit event');
select is(
 public.resolve_workflow_run_decision(
  (select decision_id from decision_fixtures where fixture='approve'),
  'ee550000-0000-4000-8000-000000000001',
  'approved',null
 ),
 'not_ready',
 'a decision cannot be resolved until its job is waiting on the saved checkpoint'
);

insert into public.execution_checkpoints(job_id,workspace_id,step_id,step_position,status,input,output,attempt,completed_at) values
 (
  'ee550000-0000-4000-8000-000000000501','ee550000-0000-4000-8000-000000000101','decision_gate',2,'succeeded','{}'::jsonb,
  jsonb_build_object('decisionId',(select decision_id from decision_fixtures where fixture='approve'),'status','pending'),1,now()
 ),
 (
  'ee550000-0000-4000-8000-000000000502','ee550000-0000-4000-8000-000000000101','decision_gate',2,'succeeded','{}'::jsonb,
  jsonb_build_object('decisionId',(select decision_id from decision_fixtures where fixture='expire'),'status','pending'),1,now()
 ),
 (
  'ee550000-0000-4000-8000-000000000503','ee550000-0000-4000-8000-000000000101','decision_gate',2,'succeeded','{}'::jsonb,
  jsonb_build_object('decisionId',(select decision_id from decision_fixtures where fixture='cancel'),'status','pending'),1,now()
 ),
 (
  'ff660000-0000-4000-8000-000000000504','ff660000-0000-4000-8000-000000000202','decision_gate',2,'succeeded','{}'::jsonb,
  jsonb_build_object('decisionId',(select decision_id from decision_fixtures where fixture='reject'),'status','pending'),1,now()
 );

update public.execution_jobs
set status='waiting',lease_token=null,lease_until=null,available_at=now()+interval '30 minutes'
where id in (
 'ee550000-0000-4000-8000-000000000501',
 'ee550000-0000-4000-8000-000000000502',
 'ee550000-0000-4000-8000-000000000503',
 'ff660000-0000-4000-8000-000000000504'
);

select throws_ok(
 $q$insert into public.workflow_run_decisions(
  workspace_id,workflow_id,run_id,job_id,workflow_version,step_id,request_key,title,expires_at
 ) values (
  'ee550000-0000-4000-8000-000000000101',
  'ee550000-0000-4000-8000-000000000301',
  'ff660000-0000-4000-8000-000000000404',
  'ff660000-0000-4000-8000-000000000504',
  1,'forged_cross_workspace_gate','forged-cross-tenant-decision','Forged cross tenant',now()+interval '1 hour'
 )$q$,
 '23503', null,
 'database foreign keys reject cross-workspace workflow decisions'
);

select is(
 public.resolve_workflow_run_decision(
  (select decision_id from decision_fixtures where fixture='approve'),
  'ee550000-0000-4000-8000-000000000001','approved','Checked scope'
 ),
 'approved',
 'authorized resolution approves the matching pending decision'
);
select is(
 (select output->>'status' from public.execution_checkpoints
  where job_id='ee550000-0000-4000-8000-000000000501' and step_id='decision_gate'),
 'approved',
 'approval atomically replaces the pending checkpoint output'
);
select ok(
 (select available_at <= now() from public.execution_jobs where id='ee550000-0000-4000-8000-000000000501')
 and (select status='waiting' from public.execution_jobs where id='ee550000-0000-4000-8000-000000000501'),
 'approval wakes the same waiting execution job'
);
select is(
 public.resolve_workflow_run_decision(
  (select decision_id from decision_fixtures where fixture='approve'),
  'ee550000-0000-4000-8000-000000000001','approved','Checked scope'
 ),
 'approved',
 'repeating the same terminal decision is idempotent'
);
select is(
 public.resolve_workflow_run_decision(
  (select decision_id from decision_fixtures where fixture='approve'),
  'ee550000-0000-4000-8000-000000000001','rejected',null
 ),
 'already_resolved',
 'a conflicting second resolution cannot override an approved decision'
);

select is(
 public.resolve_workflow_run_decision(
  (select decision_id from decision_fixtures where fixture='reject'),
  'ff660000-0000-4000-8000-000000000002','rejected','Not authorised for this request'
 ),
 'rejected',
 'a separate tenant can reject its own pending decision'
);
select is(
 (select output->>'status' from public.execution_checkpoints
  where job_id='ff660000-0000-4000-8000-000000000504' and step_id='decision_gate'),
 'rejected',
 'rejection is persisted in the same durable checkpoint'
);
select ok(
 (select available_at <= now() from public.execution_jobs where id='ff660000-0000-4000-8000-000000000504'),
 'rejection wakes the same waiting job so the runner can fail it closed'
);

update public.workflow_run_decisions
set requested_at=now()-interval '2 minutes',expires_at=now()-interval '1 second'
where id=(select decision_id from decision_fixtures where fixture='expire');

select is(
 public.cancel_execution_job(
  'ee550000-0000-4000-8000-000000000503',
  'ee550000-0000-4000-8000-000000000101',
  'ee550000-0000-4000-8000-000000000301'
 ),
 'cancelled',
 'existing execution cancellation immediately cancels a waiting approval job'
);

select is(public.expire_due_workflow_run_decisions(25),2,
 'worker expiry sweep reconciles expired and cancelled workflow decisions');

select is(
 (select status from public.workflow_run_decisions where id=(select decision_id from decision_fixtures where fixture='expire')),
 'expired',
 'overdue pending decisions transition to expired'
);
select is(
 (select output->>'status' from public.execution_checkpoints
  where job_id='ee550000-0000-4000-8000-000000000502' and step_id='decision_gate'),
 'expired',
 'expiry is stored in the same durable checkpoint'
);
select ok(
 (select available_at <= now() from public.execution_jobs where id='ee550000-0000-4000-8000-000000000502'),
 'expiry wakes the existing waiting job for fail-closed reconciliation'
);

select is(
 (select status from public.workflow_run_decisions where id=(select decision_id from decision_fixtures where fixture='cancel')),
 'invalidated',
 'cancelled workflow decisions become invalidated rather than remaining actionable'
);
select is(
 (select output->>'status' from public.execution_checkpoints
  where job_id='ee550000-0000-4000-8000-000000000503' and step_id='decision_gate'),
 'invalidated',
 'cancellation invalidation is reflected in the checkpoint'
);
select is(
 (select status from public.execution_jobs where id='ee550000-0000-4000-8000-000000000503'),
 'cancelled',
 'invalidation never wakes a cancelled execution job'
);

select set_config('test.workflow_decision_a', (select decision_id::text from decision_fixtures where fixture='approve'), true);
select set_config('test.workflow_decision_b', (select decision_id::text from decision_fixtures where fixture='reject'), true);
set local role authenticated;
select set_config('request.jwt.claims','{"sub":"ee550000-0000-4000-8000-000000000001","role":"authenticated"}',true);
select throws_ok(
 $q$select * from public.workflow_run_decisions where id=current_setting('test.workflow_decision_a')::uuid$q$,
 '42501', null,
 'Tenant A cannot directly read its own decision table without the API permission check'
);
select throws_ok(
 $q$select * from public.workflow_run_decisions where id=current_setting('test.workflow_decision_b')::uuid$q$,
 '42501', null,
 'Tenant A cannot directly read Tenant B decisions by known identifier'
);

reset role;
select is(
 (select count(*)::integer from public.audit_events
  where resource_type='workflow_run_decision'
   and event_type in ('workflow.decision.requested','workflow.decision.approved','workflow.decision.rejected','workflow.decision.expired','workflow.decision.invalidated')),
 8,
 'decision creation, approval, rejection, expiry and cancellation are all auditable'
);

select * from finish();
rollback;
