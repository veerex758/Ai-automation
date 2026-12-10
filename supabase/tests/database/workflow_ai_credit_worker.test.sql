begin;
select plan(16);

select ok(
  not has_function_privilege('authenticated','public.reserve_execution_ai_generation_usage(uuid,uuid,text,uuid,text)','EXECUTE'),
  'browser users cannot reserve worker AI credits'
);
select ok(
  not has_function_privilege('authenticated','public.consume_execution_ai_generation_usage(uuid,uuid,text,uuid,jsonb)','EXECUTE'),
  'browser users cannot settle worker AI credits'
);
select ok(
  not has_function_privilege('authenticated','public.release_execution_ai_generation_usage(uuid,uuid,text,uuid,text,jsonb)','EXECUTE'),
  'browser users cannot release worker AI credits'
);

insert into auth.users(id,aud,role,email,encrypted_password,created_at,updated_at) values
  ('a5611111-1111-4111-8111-111111111111','authenticated','authenticated','workflow-ai-owner@example.invalid','',now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
  ('b5611111-1111-4111-8111-111111111111','Workflow AI Credit Workspace','a5611111-1111-4111-8111-111111111111')
on conflict (id) do nothing;

insert into public.workspace_subscriptions(workspace_id,plan_key,status) values
  ('b5611111-1111-4111-8111-111111111111','free','active')
on conflict (workspace_id) do update set plan_key='free',status='active';

insert into public.workflows(id,workspace_id,name,description,definition,status,version,created_by) values
  ('c5611111-1111-4111-8111-111111111111','b5611111-1111-4111-8111-111111111111',
   'Worker AI credit test','Tests a lease-bound AI step reservation.',
   '{}'::jsonb,'active',1,'a5611111-1111-4111-8111-111111111111')
on conflict (id) do nothing;

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"a5611111-1111-4111-8111-111111111111","role":"authenticated"}',true);
select * from public.save_workflow_definition(
  'c5611111-1111-4111-8111-111111111111',
  '{"version":1,"nodes":[{"id":"manual","type":"trigger","title":"Manual","description":"A manual test trigger.","settings":{"event":"manual"}}]}'::jsonb
);
reset role;

insert into public.workflow_runs(
  id,workspace_id,workflow_id,workflow_version,mode,status,created_by,idempotency_key,started_at
) values (
  'd5611111-1111-4111-8111-111111111111',
  'b5611111-1111-4111-8111-111111111111',
  'c5611111-1111-4111-8111-111111111111',
  1,'live','running','a5611111-1111-4111-8111-111111111111',
  'workflow-ai-credit-test-run',now()
);

insert into public.execution_jobs(
  id,workspace_id,workflow_id,run_id,workflow_version,workflow_definition,execution_mode,
  idempotency_key,payload,status,attempts,max_attempts,lease_token,lease_until,worker_id,started_at
) values (
  'e5611111-1111-4111-8111-111111111111',
  'b5611111-1111-4111-8111-111111111111',
  'c5611111-1111-4111-8111-111111111111',
  'd5611111-1111-4111-8111-111111111111',
  1,'{"version":1,"nodes":[{"id":"manual","type":"trigger","title":"Manual","description":"A manual test trigger.","settings":{"event":"manual"}}]}'::jsonb,'live',
  'workflow-ai-credit-test-job','{}'::jsonb,'running',1,1,
  'f5611111-1111-4111-8111-111111111111',now()+interval '2 minutes','pgTAP-worker',now()
);

insert into public.execution_checkpoints(job_id,workspace_id,step_id,step_position,status)
values
  ('e5611111-1111-4111-8111-111111111111','b5611111-1111-4111-8111-111111111111','ai-step',1,'started'),
  ('e5611111-1111-4111-8111-111111111111','b5611111-1111-4111-8111-111111111111','ai-step-2',2,'started');

set local role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select set_config('request.jwt.claim.role','service_role',true);

select is(
  public.reserve_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step',
    'a6611111-1111-4111-8111-111111111111',
    repeat('a',64)
  )->>'allowed',
  'true',
  'a live worker reserves a single AI credit through the existing quota ledger'
);
select is(
  public.reserve_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step',
    'a6611111-1111-4111-8111-111111111111',
    repeat('a',64)
  )->>'reason',
  'operation_in_progress',
  'a repeated worker attempt cannot create a second hold for the same step'
);
select is(
  public.consume_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step',
    'a6611111-1111-4111-8111-111111111111',
    jsonb_build_array(jsonb_build_object(
      'provider','cloudflare','model','@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      'inputTokens',12,'outputTokens',18,'totalTokens',30,'fallbackUsed',false
    ))
  )->>'allowed',
  'true',
  'a successful worker AI step settles its held credit and provider usage atomically'
);

reset role;
select is(
  (select count(*)::integer from public.workspace_usage
   where workspace_id='b5611111-1111-4111-8111-111111111111' and metric='ai_credit'),
  1,
  'a completed worker AI step creates exactly one customer AI credit usage row'
);
select is(
  (select actor_user_id from public.workspace_usage
   where workspace_id='b5611111-1111-4111-8111-111111111111'
     and metric='ai_credit'
     and metadata->>'operation_id'='a6611111-1111-4111-8111-111111111111'),
  'a5611111-1111-4111-8111-111111111111'::uuid,
  'worker charges are attributed to the user who dispatched the workflow run'
);
select is(
  (select count(*)::integer from private.ai_provider_usage_events
   where workspace_id='b5611111-1111-4111-8111-111111111111'
     and operation_id='a6611111-1111-4111-8111-111111111111'
     and provider='cloudflare'),
  1,
  'worker provider telemetry is recorded separately from customer credits'
);

set local role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select set_config('request.jwt.claim.role','service_role',true);
select is(
  public.consume_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step',
    'a6611111-1111-4111-8111-111111111111',
    '[]'::jsonb
  )->>'duplicate',
  'true',
  'worker settlement is idempotent when a database response is retried'
);
select is(
  public.release_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step',
    'a6611111-1111-4111-8111-111111111111',
    'late_cleanup',
    '[]'::jsonb
  )->>'reason',
  'already_consumed',
  'worker cleanup cannot refund an already consumed AI credit'
);

select is(
  public.reserve_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step-2',
    'a6622222-2222-4222-8222-222222222222',
    repeat('b',64)
  )->>'allowed',
  'true',
  'a separate AI step gets its own idempotent reservation'
);
select is(
  public.release_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5611111-1111-4111-8111-111111111111',
    'ai-step-2',
    'a6622222-2222-4222-8222-222222222222',
    'provider_failed',
    '[]'::jsonb
  )->>'released',
  'true',
  'provider failure releases the second step reservation'
);

select throws_ok(
  $q$select public.reserve_execution_ai_generation_usage(
    'e5611111-1111-4111-8111-111111111111',
    'f5699999-9999-4999-8999-999999999999',
    'ai-step',
    'a6633333-3333-4333-8333-333333333333',
    repeat('c',64)
  )$q$,
  '42501',
  'workflow AI billing job lease is not active',
  'a worker with a stale lease cannot reserve credits'
);

reset role;
select is(
  (select count(*)::integer from public.workspace_usage
   where workspace_id='b5611111-1111-4111-8111-111111111111' and metric='ai_credit'),
  1,
  'a provider failure releases its hold without charging another customer credit'
);
select is(
  (select count(*)::integer from private.ai_generation_credit_reservations
   where workspace_id='b5611111-1111-4111-8111-111111111111'
     and operation_id='a6622222-2222-4222-8222-222222222222'
     and status='released'),
  1,
  'the failed step reservation is persisted as released'
);

select * from finish();
rollback;
