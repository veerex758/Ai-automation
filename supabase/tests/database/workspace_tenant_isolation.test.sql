begin;
select plan(27);

-- Two independent owners/workspaces and one workflow/lead in each workspace.
insert into auth.users(id,aud,role,email,encrypted_password,created_at,updated_at) values
  ('aa110000-0000-4000-8000-000000000001','authenticated','authenticated','tenant-a@example.invalid','',now(),now()),
  ('bb220000-0000-4000-8000-000000000002','authenticated','authenticated','tenant-b@example.invalid','',now(),now())
on conflict (id) do nothing;

insert into public.workspaces(id,name,owner_id) values
  ('aa110000-0000-4000-8000-000000000101','Tenant A isolation fixture','aa110000-0000-4000-8000-000000000001'),
  ('bb220000-0000-4000-8000-000000000202','Tenant B isolation fixture','bb220000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.workflows(id,workspace_id,name,created_by) values
  ('aa110000-0000-4000-8000-000000000301','aa110000-0000-4000-8000-000000000101','Tenant A workflow','aa110000-0000-4000-8000-000000000001'),
  ('bb220000-0000-4000-8000-000000000302','bb220000-0000-4000-8000-000000000202','Tenant B workflow','bb220000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.real_estate_leads(id,workspace_id,source,full_name,workflow_id,created_by)
values
 ('aa110000-0000-4000-8000-000000000401','aa110000-0000-4000-8000-000000000101','website','Tenant A Lead','aa110000-0000-4000-8000-000000000301','aa110000-0000-4000-8000-000000000001'),
 ('bb220000-0000-4000-8000-000000000402','bb220000-0000-4000-8000-000000000202','website','Tenant B Lead','bb220000-0000-4000-8000-000000000302','bb220000-0000-4000-8000-000000000002')
on conflict (id) do nothing;

insert into public.real_estate_followups(
 id,workspace_id,lead_id,sequence,channel,due_at,status,subject,message
) values
 ('aa110000-0000-4000-8000-000000000501','aa110000-0000-4000-8000-000000000101','aa110000-0000-4000-8000-000000000401',1,'email',now(),'pending','Tenant A follow-up','Tenant A follow-up body'),
 ('bb220000-0000-4000-8000-000000000502','bb220000-0000-4000-8000-000000000202','bb220000-0000-4000-8000-000000000402',1,'email',now(),'pending','Tenant B follow-up','Tenant B follow-up body')
on conflict (id) do nothing;

-- The ten unexpected TRUNCATE grants are removed; row-level CRUD is unaffected.
select ok(not has_table_privilege('authenticated','public.agents','TRUNCATE'),'authenticated cannot TRUNCATE agents');
select ok(not has_table_privilege('authenticated','public.agent_runs','TRUNCATE'),'authenticated cannot TRUNCATE agent runs');
select ok(not has_table_privilege('authenticated','public.marketplace_categories','TRUNCATE'),'authenticated cannot TRUNCATE marketplace categories');
select ok(not has_table_privilege('authenticated','public.marketplace_creators','TRUNCATE'),'authenticated cannot TRUNCATE marketplace creators');
select ok(not has_table_privilege('authenticated','public.marketplace_products','TRUNCATE'),'authenticated cannot TRUNCATE marketplace products');
select ok(not has_table_privilege('authenticated','public.real_estate_followups','TRUNCATE'),'authenticated cannot TRUNCATE real-estate follow-ups');
select ok(not has_table_privilege('authenticated','public.real_estate_intake_forms','TRUNCATE'),'authenticated cannot TRUNCATE real-estate intake forms');
select ok(not has_table_privilege('authenticated','public.real_estate_leads','TRUNCATE'),'authenticated cannot TRUNCATE real-estate leads');
select ok(not has_table_privilege('authenticated','public.real_estate_properties','TRUNCATE'),'authenticated cannot TRUNCATE real-estate properties');
select ok(not has_table_privilege('authenticated','public.workspace_dashboards','TRUNCATE'),'authenticated cannot TRUNCATE workspace dashboards');

-- Preserve the deliberately callable authenticated RPCs, but require hardened
-- SECURITY DEFINER search paths and deny anonymous invocation.
select is(
  (select count(*)::integer
   from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname='public' and p.prosecdef
     and p.proname = any(array[
       'consume_agent_run_usage','consume_ai_generation_usage','consume_workspace_usage',
       'get_workspace_entitlements','marketplace_create_creator_support_case',
       'marketplace_creator_earnings_summary','marketplace_install_product',
       'marketplace_my_creator_analytics','marketplace_my_creator_statements',
       'marketplace_my_creator_support_cases','marketplace_my_payout_profile',
       'marketplace_my_payouts','marketplace_my_subscriptions','marketplace_request_payout',
       'marketplace_request_subscription_cancellation','release_ai_generation_usage',
       'request_workspace_subscription_cancellation','reserve_ai_generation_usage',
       'stop_real_estate_followups','submit_marketplace_product'
     ])
     and coalesce(p.proconfig,'{}'::text[]) @> array['search_path=""']::text[]),
  20,
  'all twenty reviewed authenticated SECURITY DEFINER RPCs pin an empty search_path'
);
select ok(
  not has_function_privilege('anon','public.reserve_ai_generation_usage(uuid,uuid,text)','EXECUTE'),
  'anonymous users cannot call the AI credit reservation RPC'
);
select ok(
  has_function_privilege('authenticated','public.reserve_ai_generation_usage(uuid,uuid,text)','EXECUTE'),
  'authenticated AI workflow generation retains its required reservation RPC'
);

-- Foreign keys independently reject cross-workspace references even when callers
-- bypass application validation and possess valid IDs from two different tenants.
select throws_ok(
  $query$insert into public.real_estate_leads(workspace_id,source,full_name,workflow_id)
    values ('aa110000-0000-4000-8000-000000000101','website','Forged lead','bb220000-0000-4000-8000-000000000302')$query$,
  '23503', null,
  'a lead cannot attach a workflow belonging to another workspace'
);
select throws_ok(
  $query$insert into public.real_estate_followup_attempts(workspace_id,followup_id,attempt_number,status)
    values ('aa110000-0000-4000-8000-000000000101','bb220000-0000-4000-8000-000000000502',1,'failed')$query$,
  '23503', null,
  'a follow-up attempt cannot attach to another workspace queue row'
);

-- Owner A sees only workspace A and cannot write to or mutate workspace B.
set local role authenticated;
select set_config('request.jwt.claims','{"sub":"aa110000-0000-4000-8000-000000000001","role":"authenticated"}',true);
select is((select count(*)::integer from public.workspaces),1,'Tenant A sees only its own workspace');
select is((select count(*)::integer from public.workflows),1,'Tenant A sees only its own workflow');
select is((select count(*)::integer from public.real_estate_leads),1,'Tenant A sees only its own leads');
select is((select count(*)::integer from public.real_estate_leads where id='bb220000-0000-4000-8000-000000000402'),0,'Tenant A cannot read Tenant B lead by known UUID');
select throws_ok(
  $query$insert into public.real_estate_leads(workspace_id,source,full_name)
    values ('bb220000-0000-4000-8000-000000000202','website','Tenant A forged cross-tenant lead')$query$,
  '42501', null,
  'Tenant A cannot insert a lead into Tenant B workspace'
);
select is(
  (with changed as (
     update public.real_estate_leads set status='qualified'
     where id='bb220000-0000-4000-8000-000000000402' returning id
   ) select count(*)::integer from changed),
  0,
  'Tenant A cannot update Tenant B lead by known UUID'
);

-- Owner B gets the inverse result; the policies do not leak A through shared IDs.
select set_config('request.jwt.claims','{"sub":"bb220000-0000-4000-8000-000000000002","role":"authenticated"}',true);
select is((select count(*)::integer from public.workspaces),1,'Tenant B sees only its own workspace');
select is((select count(*)::integer from public.workflows),1,'Tenant B sees only its own workflow');
select is((select count(*)::integer from public.real_estate_leads),1,'Tenant B sees only its own leads');
select is((select count(*)::integer from public.real_estate_leads where id='aa110000-0000-4000-8000-000000000401'),0,'Tenant B cannot read Tenant A lead by known UUID');
select throws_ok(
  $query$insert into public.real_estate_leads(workspace_id,source,full_name)
    values ('aa110000-0000-4000-8000-000000000101','website','Tenant B forged cross-tenant lead')$query$,
  '42501', null,
  'Tenant B cannot insert a lead into Tenant A workspace'
);
select is(
  (with changed as (
     update public.real_estate_leads set status='qualified'
     where id='aa110000-0000-4000-8000-000000000401' returning id
   ) select count(*)::integer from changed),
  0,
  'Tenant B cannot update Tenant A lead by known UUID'
);

select * from finish();
rollback;
