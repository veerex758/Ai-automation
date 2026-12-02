begin;
select plan(9);

-- Use one owner/workspace fixture so this exercises the authenticated,
-- security-invoker RPC and its real RLS/write-guard path.
insert into auth.users(
  id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at
) values (
  'd1220000-0000-4000-8000-000000000001',
  'authenticated',
  'authenticated',
  'atomic-workflow-test@example.invalid',
  '',
  now(),
  now(),
  now()
)
on conflict (id) do nothing;

insert into public.workspaces(id, name, owner_id)
values (
  'd1220000-0000-4000-8000-000000000002',
  'Atomic workflow creation test',
  'd1220000-0000-4000-8000-000000000001'
)
on conflict (id) do nothing;

insert into public.workspace_members(workspace_id, user_id, role)
values (
  'd1220000-0000-4000-8000-000000000002',
  'd1220000-0000-4000-8000-000000000001',
  'owner'
)
on conflict (workspace_id, user_id) do nothing;

set local role authenticated;
select set_config(
  'request.jwt.claims',
  '{"sub":"d1220000-0000-4000-8000-000000000001","role":"authenticated"}',
  true
);
select set_config('request.jwt.claim.sub', 'd1220000-0000-4000-8000-000000000001', true);

-- A malformed graph passes the outer JSON-object guard but fails the existing
-- audited definition-save RPC after the provisional insert. The whole function
-- statement must roll back, leaving no empty workflow record behind.
select throws_ok(
  $query$
    select * from public.create_workflow_with_definition(
      'd1220000-0000-4000-8000-000000000002',
      'Rollback Playbook',
      'Must not remain after the definition save fails',
      'draft',
      '{}'::jsonb
    )
  $query$,
  '22023',
  null,
  'invalid workflow definition aborts the combined create-and-save transaction'
);
select is(
  (select count(*)::integer from public.workflows
   where workspace_id='d1220000-0000-4000-8000-000000000002'
     and name='Rollback Playbook'),
  0,
  'failed initial definition save leaves no orphan workflow row'
);

-- A Playbook marked active is rejected before an INSERT can occur.
select throws_ok(
  $query$
    select * from public.create_workflow_with_definition(
      'd1220000-0000-4000-8000-000000000002',
      'Active Playbook rejection',
      'Playbooks require a separate activation flow',
      'active',
      '{"version":1,"nodes":[{"id":"start","type":"trigger","title":"Start","description":"Manual start","settings":{"event":"manual"}}],"playbook":{"schema":"rexnora.playbook"}}'::jsonb
    )
  $query$,
  '22023',
  'New Playbooks must be saved as inactive drafts',
  'database RPC rejects an active Playbook'
);
select is(
  (select count(*)::integer from public.workflows
   where workspace_id='d1220000-0000-4000-8000-000000000002'
     and name='Active Playbook rejection'),
  0,
  'rejected active Playbook creates no workflow row'
);

select *
from public.create_workflow_with_definition(
  'd1220000-0000-4000-8000-000000000002',
  'Saved Playbook',
  'A persisted inactive Playbook test fixture',
  'draft',
  '{
    "version":1,
    "nodes":[
      {
        "id":"start",
        "type":"trigger",
        "title":"Start",
        "description":"Manual start",
        "settings":{"event":"manual"}
      }
    ],
    "playbook":{"schema":"rexnora.playbook","schemaVersion":1}
  }'::jsonb
);

select is(
  (select count(*)::integer from public.workflows
   where workspace_id='d1220000-0000-4000-8000-000000000002'
     and name='Saved Playbook'),
  1,
  'valid Playbook returns a confirmed saved workflow record'
);
select is(
  (select status from public.workflows
   where workspace_id='d1220000-0000-4000-8000-000000000002'
     and name='Saved Playbook'),
  'draft',
  'new Playbook persists with inactive draft status'
);
select is(
  (select definition->'playbook'->>'schema' from public.workflows
   where workspace_id='d1220000-0000-4000-8000-000000000002'
     and name='Saved Playbook'),
  'rexnora.playbook',
  'saved workflow definition includes the Playbook policy envelope'
);
select is(
  (select count(*)::integer
   from public.workflow_versions v
   where v.workflow_id=(
     select id from public.workflows
     where workspace_id='d1220000-0000-4000-8000-000000000002'
       and name='Saved Playbook'
   )),
  1,
  'first validated definition and version history commit together'
);
select is(
  (select count(*)::integer
   from public.audit_events a
   where a.resource_id=(
     select id::text from public.workflows
     where workspace_id='d1220000-0000-4000-8000-000000000002'
       and name='Saved Playbook'
   )
     and a.event_type='workflow.definition_saved'),
  1,
  'first definition save emits its audit event in the same transaction'
);

select * from finish();
rollback;
