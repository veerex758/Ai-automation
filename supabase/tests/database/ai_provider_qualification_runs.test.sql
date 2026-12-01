begin;
select plan(13);

select has_table(
  'public',
  'ai_provider_qualification_runs',
  'resumable provider qualification runs are stored in the public schema'
);

select ok(
  (select relrowsecurity from pg_class where oid = 'public.ai_provider_qualification_runs'::regclass),
  'qualification run table has row-level security enabled'
);

select ok(
  not has_table_privilege('anon','public.ai_provider_qualification_runs','SELECT'),
  'anonymous clients cannot read qualification progress'
);

select ok(
  not has_table_privilege('authenticated','public.ai_provider_qualification_runs','SELECT'),
  'authenticated clients cannot read qualification progress directly'
);

select ok(
  has_table_privilege('service_role','public.ai_provider_qualification_runs','SELECT,INSERT,UPDATE'),
  'server service role can access qualification progress'
);

select ok(
  to_regclass('public.ai_provider_qualification_runs_one_active_provider_idx') is not null,
  'one active qualification run per workspace/provider is enforced by a unique index'
);

select has_function(
  'public',
  'claim_ai_provider_qualification_run',
  array['uuid','uuid','integer'],
  'qualification run leases are claimed atomically'
);

select has_function(
  'public',
  'append_ai_provider_qualification_batch',
  array['uuid','uuid','uuid','integer','integer','integer','jsonb','jsonb','jsonb','jsonb','timestamp with time zone'],
  'qualification batches advance the persisted cursor atomically'
);

select ok(
  not has_function_privilege('anon','public.claim_ai_provider_qualification_run(uuid,uuid,integer)','EXECUTE'),
  'anonymous clients cannot claim qualification leases'
);

select ok(
  not has_function_privilege('authenticated','public.append_ai_provider_qualification_batch(uuid,uuid,uuid,integer,integer,integer,jsonb,jsonb,jsonb,jsonb,timestamp with time zone)','EXECUTE'),
  'authenticated clients cannot append qualification results'
);

select ok(
  has_function_privilege('service_role','public.claim_ai_provider_qualification_run(uuid,uuid,integer)','EXECUTE'),
  'service role can claim qualification leases'
);

select ok(
  has_function_privilege('service_role','public.append_ai_provider_qualification_batch(uuid,uuid,uuid,integer,integer,integer,jsonb,jsonb,jsonb,jsonb,timestamp with time zone)','EXECUTE'),
  'service role can append qualification results'
);

select ok(
  not exists (
    select 1
    from pg_proc
    where oid in (
      'public.claim_ai_provider_qualification_run(uuid,uuid,integer)'::regprocedure,
      'public.append_ai_provider_qualification_batch(uuid,uuid,uuid,integer,integer,integer,jsonb,jsonb,jsonb,jsonb,timestamp with time zone)'::regprocedure
    )
    and prosecdef
  ),
  'qualification RPCs use invoker rights rather than SECURITY DEFINER'
);

select * from finish();
rollback;
