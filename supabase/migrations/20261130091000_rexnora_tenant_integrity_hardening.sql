-- Tenant-integrity hardening for the existing workspace model.
-- This is additive: it does not replace RLS, the workflow runtime, or the real-estate schema.

-- RLS does not constrain TRUNCATE. Remove the unexpectedly broad table privilege
-- from authenticated clients while retaining their existing row-scoped CRUD grants.
revoke truncate on table
  public.agents,
  public.agent_runs,
  public.marketplace_categories,
  public.marketplace_creators,
  public.marketplace_products,
  public.real_estate_followups,
  public.real_estate_intake_forms,
  public.real_estate_leads,
  public.real_estate_properties,
  public.workspace_dashboards
from authenticated;

-- Parent keys for tenant-aware relationships. Existing IDs remain primary keys;
-- these alternate unique keys allow the database to bind child rows to one tenant.
create unique index if not exists workflow_runs_id_workspace_unique_idx
  on public.workflow_runs(id, workspace_id);
create unique index if not exists real_estate_followups_id_workspace_unique_idx
  on public.real_estate_followups(id, workspace_id);
create unique index if not exists real_estate_properties_id_workspace_unique_idx
  on public.real_estate_properties(id, workspace_id);
create unique index if not exists google_connections_id_workspace_unique_idx
  on public.google_connections(id, workspace_id);

-- Workflow execution must never combine a workflow from one workspace with a run
-- or step record from another workspace.
alter table public.workflow_runs
  drop constraint if exists workflow_runs_workflow_id_fkey;
alter table public.workflow_runs
  add constraint workflow_runs_workflow_workspace_fk
  foreign key (workflow_id, workspace_id)
  references public.workflows(id, workspace_id)
  on delete cascade;

alter table public.workflow_run_steps
  drop constraint if exists workflow_run_steps_run_id_fkey;
alter table public.workflow_run_steps
  add constraint workflow_run_steps_run_workspace_fk
  foreign key (run_id, workspace_id)
  references public.workflow_runs(id, workspace_id)
  on delete cascade;

-- Real-estate leads can only refer to workflows and runs belonging to the same
-- workspace. Preserve the prior SET NULL behavior without nulling workspace_id.
alter table public.real_estate_leads
  drop constraint if exists real_estate_leads_workflow_id_fkey;
alter table public.real_estate_leads
  add constraint real_estate_leads_workflow_workspace_fk
  foreign key (workflow_id, workspace_id)
  references public.workflows(id, workspace_id)
  on delete set null (workflow_id);

alter table public.real_estate_leads
  drop constraint if exists real_estate_leads_workflow_run_id_fkey;
alter table public.real_estate_leads
  add constraint real_estate_leads_run_workspace_fk
  foreign key (workflow_run_id, workspace_id)
  references public.workflow_runs(id, workspace_id)
  on delete set null (workflow_run_id);

-- Follow-up attempt and dispatch authorizations are tenant-bound to the exact
-- queue row and lead; matching IDs alone are not sufficient.
alter table public.real_estate_followup_attempts
  drop constraint if exists real_estate_followup_attempts_followup_id_fkey;
alter table public.real_estate_followup_attempts
  add constraint real_estate_followup_attempts_followup_workspace_fk
  foreign key (followup_id, workspace_id)
  references public.real_estate_followups(id, workspace_id)
  on delete cascade;

alter table public.real_estate_followup_dispatch_authorizations
  drop constraint if exists real_estate_followup_dispatch_authorizations_followup_id_fkey;
alter table public.real_estate_followup_dispatch_authorizations
  drop constraint if exists real_estate_dispatch_auth_followup_workspace_fk;
alter table public.real_estate_followup_dispatch_authorizations
  add constraint real_estate_dispatch_auth_followup_workspace_fk
  foreign key (followup_id, workspace_id)
  references public.real_estate_followups(id, workspace_id)
  on delete cascade;

alter table public.real_estate_followup_dispatch_authorizations
  drop constraint if exists real_estate_followup_dispatch_authorizations_lead_id_fkey;
alter table public.real_estate_followup_dispatch_authorizations
  add constraint real_estate_followup_dispatch_authorizations_lead_workspace_fk
  foreign key (lead_id, workspace_id)
  references public.real_estate_leads(id, workspace_id)
  on delete cascade;

-- Channel delivery and CRM records are children of a lead in the same workspace.
alter table public.real_estate_channel_deliveries
  drop constraint if exists real_estate_channel_deliveries_lead_id_fkey;
alter table public.real_estate_channel_deliveries
  add constraint real_estate_channel_deliveries_lead_workspace_fk
  foreign key (lead_id, workspace_id)
  references public.real_estate_leads(id, workspace_id)
  on delete cascade;

alter table public.real_estate_crm_syncs
  drop constraint if exists real_estate_crm_syncs_lead_id_fkey;
alter table public.real_estate_crm_syncs
  add constraint real_estate_crm_syncs_lead_workspace_fk
  foreign key (lead_id, workspace_id)
  references public.real_estate_leads(id, workspace_id)
  on delete cascade;

-- Inspection bookings bind their lead, property, agent, and Google connection to
-- one workspace. Nullable references clear only their nullable ID column.
alter table public.real_estate_inspection_bookings
  drop constraint if exists real_estate_inspection_bookings_lead_id_fkey;
alter table public.real_estate_inspection_bookings
  add constraint real_estate_inspection_bookings_lead_workspace_fk
  foreign key (lead_id, workspace_id)
  references public.real_estate_leads(id, workspace_id)
  on delete cascade;

alter table public.real_estate_inspection_bookings
  drop constraint if exists real_estate_inspection_bookings_property_id_fkey;
alter table public.real_estate_inspection_bookings
  add constraint real_estate_inspection_bookings_property_workspace_fk
  foreign key (property_id, workspace_id)
  references public.real_estate_properties(id, workspace_id)
  on delete set null (property_id);

alter table public.real_estate_inspection_bookings
  drop constraint if exists real_estate_inspection_bookings_agent_id_fkey;
alter table public.real_estate_inspection_bookings
  add constraint real_estate_inspection_bookings_agent_workspace_fk
  foreign key (workspace_id, agent_id)
  references public.agents(workspace_id, id)
  on delete set null (agent_id);

alter table public.real_estate_inspection_bookings
  drop constraint if exists real_estate_inspection_bookings_google_connection_id_fkey;
alter table public.real_estate_inspection_bookings
  add constraint real_estate_inspection_bookings_google_workspace_fk
  foreign key (google_connection_id, workspace_id)
  references public.google_connections(id, workspace_id)
  on delete restrict;

-- Task lead and assignee relationships must also remain in the task workspace.
alter table public.real_estate_tasks
  drop constraint if exists real_estate_tasks_lead_id_fkey;
alter table public.real_estate_tasks
  add constraint real_estate_tasks_lead_workspace_fk
  foreign key (lead_id, workspace_id)
  references public.real_estate_leads(id, workspace_id)
  on delete cascade;

alter table public.real_estate_tasks
  drop constraint if exists real_estate_tasks_assigned_agent_id_fkey;
alter table public.real_estate_tasks
  add constraint real_estate_tasks_agent_workspace_fk
  foreign key (workspace_id, assigned_agent_id)
  references public.agents(workspace_id, id)
  on delete set null (assigned_agent_id);

-- Scheduled workflows are already keyed to a workspace by application logic;
-- enforce the same invariant at the database boundary.
alter table public.workflow_schedules
  drop constraint if exists workflow_schedules_workflow_id_fkey;
alter table public.workflow_schedules
  add constraint workflow_schedules_workflow_workspace_fk
  foreign key (workflow_id, workspace_id)
  references public.workflows(id, workspace_id)
  on delete cascade;

comment on constraint real_estate_leads_workflow_workspace_fk on public.real_estate_leads
  is 'A lead may reference only a workflow in its own workspace.';
comment on constraint real_estate_leads_run_workspace_fk on public.real_estate_leads
  is 'A lead may reference only an execution run in its own workspace.';
