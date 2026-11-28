-- Aggregate provider health into hourly workspace buckets. No request payloads are stored.
create table if not exists private.ai_provider_health_hourly (
 workspace_id uuid not null references public.workspaces(id) on delete cascade,
 bucket_start timestamptz not null,
 provider text not null check(provider in ('gemini','groq','cloudflare','openai','platform')),
 model text not null check(model ~ '^[A-Za-z0-9@._:/-]{1,120}$'),
 task text not null check(task in ('workflow_generation','workflow_schema_repair','workflow_debugging','lead_qualification','email_drafting','data_extraction','summarization','agent_tool_calling')),
 request_count bigint not null default 0 check(request_count>=0),
 success_count bigint not null default 0 check(success_count>=0 and success_count<=request_count),
 rate_limit_count bigint not null default 0 check(rate_limit_count>=0),
 overload_count bigint not null default 0 check(overload_count>=0),
 total_latency_ms bigint not null default 0 check(total_latency_ms>=0),
 fallback_count bigint not null default 0 check(fallback_count>=0 and fallback_count<=request_count),
 schema_evaluated_count bigint not null default 0 check(schema_evaluated_count>=0 and schema_evaluated_count<=request_count),
 schema_failure_count bigint not null default 0 check(schema_failure_count>=0 and schema_failure_count<=schema_evaluated_count),
 input_tokens bigint not null default 0 check(input_tokens>=0),
 output_tokens bigint not null default 0 check(output_tokens>=0),
 credits_charged bigint not null default 0 check(credits_charged>=0),
 credits_rolled_back bigint not null default 0 check(credits_rolled_back>=0),
 updated_at timestamptz not null default now(),
 primary key(workspace_id,bucket_start,provider,model,task)
);
alter table private.ai_provider_health_hourly enable row level security;
revoke all on private.ai_provider_health_hourly from public,anon,authenticated,service_role;
grant usage on schema private to service_role;

create or replace function public.record_ai_provider_health_metric(p_workspace_id uuid,p_event jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_kind text;v_provider text;v_model text;v_task text;v_bucket timestamptz:=date_trunc('hour',clock_timestamp());
 v_outcome text;v_action text;v_status integer;v_latency bigint;v_fallback boolean;
 v_schema_evaluated boolean;v_schema_failure boolean;v_input_tokens bigint;v_output_tokens bigint;v_credits bigint;v_key text;
begin
 if coalesce((select auth.jwt()->>'role'),'')<>'service_role' then raise exception 'service role required' using errcode='42501';end if;
 if p_workspace_id is null or p_event is null or jsonb_typeof(p_event)<>'object' then raise exception 'invalid provider health event' using errcode='22023';end if;
 if not exists(select 1 from public.workspaces where id=p_workspace_id) then raise exception 'workspace not found' using errcode='P0002';end if;
 v_kind:=p_event->>'kind';
 if v_kind='attempt' then
  for v_key in select jsonb_object_keys(p_event) loop
   if v_key not in ('kind','provider','model','task','outcome','status_code','latency_ms','fallback_used','schema_evaluated','schema_failure','input_tokens','output_tokens') then raise exception 'unsupported provider health field' using errcode='22023';end if;
  end loop;
 elsif v_kind='credit' then
  for v_key in select jsonb_object_keys(p_event) loop
   if v_key not in ('kind','provider','model','task','action','credits') then raise exception 'unsupported provider credit field' using errcode='22023';end if;
  end loop;
 else raise exception 'unsupported provider health event kind' using errcode='22023';end if;
 v_provider:=p_event->>'provider';v_model:=p_event->>'model';v_task:=p_event->>'task';
 if v_provider not in ('gemini','groq','cloudflare','openai','platform') or v_model is null or v_model !~ '^[A-Za-z0-9@._:/-]{1,120}$'
  or v_task not in ('workflow_generation','workflow_schema_repair','workflow_debugging','lead_qualification','email_drafting','data_extraction','summarization','agent_tool_calling')
 then raise exception 'invalid provider health dimensions' using errcode='22023';end if;
 if v_kind='attempt' then
  if v_provider='platform' then raise exception 'platform cannot record provider attempts' using errcode='22023';end if;
  v_outcome:=p_event->>'outcome';v_status:=nullif(p_event->>'status_code','')::integer;
  v_latency:=coalesce(nullif(p_event->>'latency_ms','')::bigint,0);
  v_fallback:=coalesce((p_event->>'fallback_used')::boolean,false);
  v_schema_evaluated:=coalesce((p_event->>'schema_evaluated')::boolean,false);
  v_schema_failure:=coalesce((p_event->>'schema_failure')::boolean,false);
  v_input_tokens:=coalesce(nullif(p_event->>'input_tokens','')::bigint,0);
  v_output_tokens:=coalesce(nullif(p_event->>'output_tokens','')::bigint,0);
  if v_outcome not in ('success','failure') or (v_status is not null and v_status not between 100 and 599)
   or v_latency not between 0 and 600000 or v_input_tokens not between 0 and 1000000000
   or v_output_tokens not between 0 and 1000000000 or (v_schema_failure and not v_schema_evaluated)
  then raise exception 'invalid provider attempt metrics' using errcode='22023';end if;
  insert into private.ai_provider_health_hourly(workspace_id,bucket_start,provider,model,task,request_count,success_count,rate_limit_count,overload_count,total_latency_ms,fallback_count,schema_evaluated_count,schema_failure_count,input_tokens,output_tokens,updated_at)
  values(p_workspace_id,v_bucket,v_provider,v_model,v_task,1,case when v_outcome='success' then 1 else 0 end,case when v_status=429 then 1 else 0 end,case when v_status=503 then 1 else 0 end,v_latency,case when v_fallback then 1 else 0 end,case when v_schema_evaluated then 1 else 0 end,case when v_schema_failure then 1 else 0 end,v_input_tokens,v_output_tokens,now())
  on conflict(workspace_id,bucket_start,provider,model,task) do update set
   request_count=private.ai_provider_health_hourly.request_count+1,
   success_count=private.ai_provider_health_hourly.success_count+excluded.success_count,
   rate_limit_count=private.ai_provider_health_hourly.rate_limit_count+excluded.rate_limit_count,
   overload_count=private.ai_provider_health_hourly.overload_count+excluded.overload_count,
   total_latency_ms=private.ai_provider_health_hourly.total_latency_ms+excluded.total_latency_ms,
   fallback_count=private.ai_provider_health_hourly.fallback_count+excluded.fallback_count,
   schema_evaluated_count=private.ai_provider_health_hourly.schema_evaluated_count+excluded.schema_evaluated_count,
   schema_failure_count=private.ai_provider_health_hourly.schema_failure_count+excluded.schema_failure_count,
   input_tokens=private.ai_provider_health_hourly.input_tokens+excluded.input_tokens,
   output_tokens=private.ai_provider_health_hourly.output_tokens+excluded.output_tokens,updated_at=now();
 else
  if v_provider='platform' and (v_model<>'credit-reservation' or v_task<>'workflow_generation') then raise exception 'invalid platform credit dimension' using errcode='22023';end if;
  v_action:=p_event->>'action';v_credits:=nullif(p_event->>'credits','')::bigint;
  if v_action not in ('charged','rolled_back') or v_credits is null or v_credits not between 1 and 1000000 then raise exception 'invalid provider credit metric' using errcode='22023';end if;
  insert into private.ai_provider_health_hourly(workspace_id,bucket_start,provider,model,task,credits_charged,credits_rolled_back,updated_at)
  values(p_workspace_id,v_bucket,v_provider,v_model,v_task,case when v_action='charged' then v_credits else 0 end,case when v_action='rolled_back' then v_credits else 0 end,now())
  on conflict(workspace_id,bucket_start,provider,model,task) do update set
   credits_charged=private.ai_provider_health_hourly.credits_charged+excluded.credits_charged,
   credits_rolled_back=private.ai_provider_health_hourly.credits_rolled_back+excluded.credits_rolled_back,updated_at=now();
 end if;
 delete from private.ai_provider_health_hourly where bucket_start<now()-interval '90 days';
 return jsonb_build_object('recorded',true);
end $$;

create or replace function public.get_ai_provider_health_metrics(p_workspace_id uuid,p_since timestamptz,p_until timestamptz)
returns table(provider text,model text,task text,request_count bigint,success_count bigint,rate_limit_count bigint,overload_count bigint,total_latency_ms bigint,fallback_count bigint,schema_evaluated_count bigint,schema_failure_count bigint,input_tokens bigint,output_tokens bigint,credits_charged bigint,credits_rolled_back bigint)
language plpgsql security definer set search_path='' as $$
begin
 if coalesce((select auth.jwt()->>'role'),'')<>'service_role' then raise exception 'service role required' using errcode='42501';end if;
 if p_workspace_id is null or p_since is null or p_until is null or p_since>=p_until or p_until>now()+interval '5 minutes' or p_since<now()-interval '90 days' then raise exception 'invalid provider health window' using errcode='22023';end if;
 return query select h.provider,h.model,h.task,sum(h.request_count)::bigint,sum(h.success_count)::bigint,sum(h.rate_limit_count)::bigint,sum(h.overload_count)::bigint,sum(h.total_latency_ms)::bigint,sum(h.fallback_count)::bigint,sum(h.schema_evaluated_count)::bigint,sum(h.schema_failure_count)::bigint,sum(h.input_tokens)::bigint,sum(h.output_tokens)::bigint,sum(h.credits_charged)::bigint,sum(h.credits_rolled_back)::bigint
 from private.ai_provider_health_hourly h where h.workspace_id=p_workspace_id and h.bucket_start>=p_since and h.bucket_start<p_until group by h.provider,h.model,h.task order by h.provider,h.model,h.task;
end $$;
revoke all on function public.record_ai_provider_health_metric(uuid,jsonb) from public,anon,authenticated;
revoke all on function public.get_ai_provider_health_metrics(uuid,timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function public.record_ai_provider_health_metric(uuid,jsonb) to service_role;
grant execute on function public.get_ai_provider_health_metrics(uuid,timestamptz,timestamptz) to service_role;
