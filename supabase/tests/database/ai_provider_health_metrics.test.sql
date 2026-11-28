begin;
select plan(20);
select ok(not has_table_privilege('anon','private.ai_provider_health_hourly','SELECT'),'anon cannot read provider health aggregates');
select ok(not has_table_privilege('authenticated','private.ai_provider_health_hourly','SELECT'),'authenticated cannot read provider health aggregates');
select ok(not has_table_privilege('service_role','private.ai_provider_health_hourly','SELECT'),'service role writes only through the RPC');
select ok(not has_function_privilege('anon','public.record_ai_provider_health_metric(uuid,jsonb)','EXECUTE'),'anon cannot write provider health metrics');
select ok(not has_function_privilege('authenticated','public.record_ai_provider_health_metric(uuid,jsonb)','EXECUTE'),'authenticated cannot write provider health metrics');
select ok(has_function_privilege('service_role','public.record_ai_provider_health_metric(uuid,jsonb)','EXECUTE'),'service role can write metrics');
select ok(not has_function_privilege('authenticated','public.get_ai_provider_health_metrics(uuid,timestamptz,timestamptz)','EXECUTE'),'authenticated cannot query admin aggregates');
select ok(has_function_privilege('service_role','public.get_ai_provider_health_metrics(uuid,timestamptz,timestamptz)','EXECUTE'),'service role can query provider metrics');
-- Deterministic workspace exists before RPC input validation; transaction rolls it back.
insert into auth.users(id,aud,role,email,encrypted_password,created_at,updated_at) values
 ('a6111111-1111-4111-8111-111111111111','authenticated','authenticated','provider-health-owner@example.invalid','',now(),now())
 on conflict(id) do nothing;
insert into public.workspaces(id,name,owner_id) values
 ('b6111111-1111-4111-8111-111111111111','Provider Health Test Workspace','a6111111-1111-4111-8111-111111111111')
 on conflict(id) do nothing;
set local role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
select throws_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"attempt","provider":"gemini","model":"gemini-3.8-flash","task":"summarization","outcome":"success","status_code":200,"latency_ms":10,"fallback_used":false,"schema_evaluated":false,"schema_failure":false,"input_tokens":2,"output_tokens":1,"prompt":"private lead data"}'::jsonb)$$,'22023','unsupported provider health field','RPC rejects prompts and unapproved fields');
select throws_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"attempt","provider":"gemini","model":"gemini-3.8-flash","task":"summarization","outcome":"success","status_code":200,"latency_ms":10,"fallback_used":false,"schema_evaluated":false,"schema_failure":false,"input_tokens":2,"output_tokens":1,"api_key":"credential"}'::jsonb)$$,'22023','unsupported provider health field','RPC rejects API keys and credentials');
select lives_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"attempt","provider":"gemini","model":"gemini-3.8-flash","task":"workflow_generation","outcome":"success","status_code":200,"latency_ms":100,"fallback_used":false,"schema_evaluated":true,"schema_failure":false,"input_tokens":120,"output_tokens":40}'::jsonb)$$,'success aggregate is stored');
select lives_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"attempt","provider":"gemini","model":"gemini-3.8-flash","task":"workflow_generation","outcome":"failure","status_code":429,"latency_ms":200,"fallback_used":true,"schema_evaluated":true,"schema_failure":true,"input_tokens":0,"output_tokens":0}'::jsonb)$$,'429 and schema failure are stored');
select lives_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"attempt","provider":"groq","model":"openai/gpt-oss-120b","task":"agent_tool_calling","outcome":"failure","status_code":503,"latency_ms":300,"fallback_used":true,"schema_evaluated":false,"schema_failure":false,"input_tokens":0,"output_tokens":0}'::jsonb)$$,'503 overload is stored');
select lives_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"credit","provider":"platform","model":"credit-reservation","task":"workflow_generation","action":"charged","credits":1}'::jsonb)$$,'credit charge is stored');
select lives_ok($$select public.record_ai_provider_health_metric('b6111111-1111-4111-8111-111111111111','{"kind":"credit","provider":"platform","model":"credit-reservation","task":"workflow_generation","action":"rolled_back","credits":1}'::jsonb)$$,'credit rollback is stored');
select is((select request_count::integer from public.get_ai_provider_health_metrics('b6111111-1111-4111-8111-111111111111',now()-interval '1 hour',now()+interval '1 minute') where provider='gemini' and task='workflow_generation'),2,'attempts aggregate');
select is((select success_count::integer from public.get_ai_provider_health_metrics('b6111111-1111-4111-8111-111111111111',now()-interval '1 hour',now()+interval '1 minute') where provider='gemini' and task='workflow_generation'),1,'successful attempts aggregate');
select is((select overload_count::integer from public.get_ai_provider_health_metrics('b6111111-1111-4111-8111-111111111111',now()-interval '1 hour',now()+interval '1 minute') where provider='groq' and task='agent_tool_calling'),1,'503 overloads aggregate');
select is((select rate_limit_count::integer from public.get_ai_provider_health_metrics('b6111111-1111-4111-8111-111111111111',now()-interval '1 hour',now()+interval '1 minute') where provider='gemini' and task='workflow_generation'),1,'429 count aggregates');
select is((select credits_rolled_back::integer from public.get_ai_provider_health_metrics('b6111111-1111-4111-8111-111111111111',now()-interval '1 hour',now()+interval '1 minute') where provider='platform' and task='workflow_generation'),1,'credit rollback aggregates');
reset role;
select * from finish();
rollback;
