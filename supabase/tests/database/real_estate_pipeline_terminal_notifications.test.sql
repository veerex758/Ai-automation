begin;
select plan(14);

insert into auth.users(id,aud,role,email,encrypted_password,created_at,updated_at) values
  ('cc330000-0000-4000-8000-000000000003','authenticated','authenticated','terminal-worker@example.invalid','',now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
  ('cc330000-0000-4000-8000-000000000303','Terminal notification fixture','cc330000-0000-4000-8000-000000000003')
on conflict (id) do nothing;

insert into public.real_estate_leads(id,workspace_id,source,full_name)
values
 ('cc330000-0000-4000-8000-000000000403','cc330000-0000-4000-8000-000000000303','website','Terminal failure fixture'),
 ('cc330000-0000-4000-8000-000000000404','cc330000-0000-4000-8000-000000000303','website','Retry cap fixture'),
 ('cc330000-0000-4000-8000-000000000405','cc330000-0000-4000-8000-000000000303','website','Normal pipeline fixture')
on conflict (id) do nothing;

update public.real_estate_leads
set pipeline_status='failed',
    pipeline_attempt_count=20,
    pipeline_next_attempt_at=now(),
    pipeline_last_error_code='AI_RATE_LIMITED',
    terminal_failure_notification_status='pending',
    terminal_failure_notification_attempt_count=0,
    terminal_failure_notification_next_attempt_at=now()
where id='cc330000-0000-4000-8000-000000000403'
  and workspace_id='cc330000-0000-4000-8000-000000000303';

select is(
  (select job_type from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000403','cc330000-0000-4000-8000-000000000303')),
  'terminal_failure_notification'::text,
  'an exhausted lead is claimed as a terminal notification, not another qualification attempt'
);
select is(
  (select pipeline_attempt_count from public.real_estate_leads where id='cc330000-0000-4000-8000-000000000403'),
  20::smallint,
  'terminal notification does not increment the exhausted pipeline attempt count'
);
select is(
  (select terminal_failure_notification_attempt_count from public.real_estate_leads where id='cc330000-0000-4000-8000-000000000403'),
  1::smallint,
  'terminal notification attempts are bounded and counted separately'
);
select is(
  (select count(*) from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000403','cc330000-0000-4000-8000-000000000303')),
  0::bigint,
  'an active lease prevents a second worker from claiming the same terminal job'
);

-- An expired terminal-alert lease is recovered and can be claimed again.
update public.real_estate_leads
set pipeline_lease_until=now()-interval '1 minute'
where id='cc330000-0000-4000-8000-000000000403'
  and workspace_id='cc330000-0000-4000-8000-000000000303';

select is(
  (select job_type from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000403','cc330000-0000-4000-8000-000000000303')),
  'terminal_failure_notification'::text,
  'an expired terminal-alert lease is recovered by the same claim function'
);
select is(
  (select terminal_failure_notification_attempt_count from public.real_estate_leads where id='cc330000-0000-4000-8000-000000000403'),
  2::smallint,
  'recovery advances only the terminal notification attempt counter'
);

-- Accepted terminal notifications are final and never re-sent.
update public.real_estate_leads
set pipeline_status='failed',
    terminal_failure_notification_status='accepted',
    terminal_failure_notified_at=now(),
    pipeline_lease_token=null,
    pipeline_lease_until=null
where id='cc330000-0000-4000-8000-000000000403'
  and workspace_id='cc330000-0000-4000-8000-000000000303';

select is(
  (select count(*) from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000403','cc330000-0000-4000-8000-000000000303')),
  0::bigint,
  'an accepted terminal notification is not queued again'
);

-- Exhausted notification retry attempts stop at the configured limit.
update public.real_estate_leads
set pipeline_status='failed',
    pipeline_attempt_count=20,
    terminal_failure_notification_status='failed',
    terminal_failure_notification_attempt_count=5,
    terminal_failure_notification_next_attempt_at=now()
where id='cc330000-0000-4000-8000-000000000404'
  and workspace_id='cc330000-0000-4000-8000-000000000303';

select is(
  (select count(*) from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000404','cc330000-0000-4000-8000-000000000303')),
  0::bigint,
  'terminal notification retries stop after five attempts'
);

-- Ordinary intake still uses the same pipeline job type and its own attempt counter.
update public.real_estate_leads
set pipeline_status='pending',
    pipeline_attempt_count=0,
    pipeline_next_attempt_at=now()
where id='cc330000-0000-4000-8000-000000000405'
  and workspace_id='cc330000-0000-4000-8000-000000000303';

select is(
  (select job_type from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000405','cc330000-0000-4000-8000-000000000303')),
  'pipeline'::text,
  'normal intake remains on the existing pipeline job path'
);
select is(
  (select pipeline_attempt_count from public.real_estate_leads where id='cc330000-0000-4000-8000-000000000405'),
  1::smallint,
  'normal pipeline attempts keep their existing bounded counter'
);
select is(
  (select count(*) from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000405','cc330000-0000-4000-8000-000000000303')),
  0::bigint,
  'the active normal pipeline lease prevents a duplicate qualification run'
);
update public.real_estate_leads
set pipeline_lease_until=now()-interval '1 minute'
where id='cc330000-0000-4000-8000-000000000405'
  and workspace_id='cc330000-0000-4000-8000-000000000303';
select is(
  (select job_type from public.claim_due_real_estate_lead_pipeline(10,180,'cc330000-0000-4000-8000-000000000405','cc330000-0000-4000-8000-000000000303')),
  'pipeline'::text,
  'an expired normal pipeline lease is recovered by the existing claim function'
);
select is(
  (select pipeline_attempt_count from public.real_estate_leads where id='cc330000-0000-4000-8000-000000000405'),
  2::smallint,
  'normal recovery increments the pipeline attempt counter exactly once'
);
select ok(
  exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname='claim_due_real_estate_lead_pipeline'
      and pg_get_function_result(p.oid) like '%job_type text%'),
  'the existing claim RPC exposes the job type without creating another queue'
);

select * from finish();
rollback;
