-- One workspace-scoped operational request record shared by the first two verticals.
-- Clinic records intentionally exclude free-text clinical notes and symptom fields.
create table if not exists public.workspace_business_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  industry text not null check (industry in ('home_services','private_clinic')),
  request_type text not null check (request_type in (
    'service_request','estimate_request','inspection_request','appointment_request','callback_request'
  )),
  source text not null default 'manual' check (source in ('manual','web_form','webhook')),
  source_event_id varchar(200),
  customer_name varchar(160) not null check (length(trim(customer_name)) between 1 and 160),
  email varchar(254),
  phone varchar(40),
  contact_preference text not null default 'email'
    check (contact_preference in ('email','phone','whatsapp')),
  consent_status text not null default 'unknown'
    check (consent_status in ('unknown','granted','withdrawn')),
  consent_at timestamptz,
  consent_text varchar(500),
  requested_service varchar(120) not null check (length(trim(requested_service)) between 1 and 120),
  service_area varchar(200),
  request_summary varchar(1000),
  preferred_appointment_at timestamptz,
  status text not null default 'new'
    check (status in ('new','needs_review','approved','scheduled','in_progress','completed','cancelled','closed')),
  workflow_run_id uuid,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint workspace_business_requests_contact
    check (email is not null or phone is not null),
  constraint workspace_business_requests_email
    check (email is null or (email = btrim(email) and email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$')),
  constraint workspace_business_requests_phone
    check (phone is null or (phone = btrim(phone) and phone ~ '^[+]?[0-9][0-9() -]{5,38}$')),
  constraint workspace_business_requests_contact_preference
    check (
      (contact_preference = 'email' and email is not null)
      or (contact_preference in ('phone','whatsapp') and phone is not null)
    ),
  constraint workspace_business_requests_industry_type
    check (
      (industry = 'home_services' and request_type in ('service_request','estimate_request','inspection_request','callback_request'))
      or
      (industry = 'private_clinic' and request_type in ('appointment_request','callback_request'))
    ),
  constraint workspace_business_requests_service_category
    check (
      (industry = 'home_services' and requested_service in ('hvac','roofing','plumbing','solar'))
      or
      (industry = 'private_clinic' and requested_service in ('dental','medspa','physiotherapy','general_appointment'))
    ),
  constraint workspace_business_requests_home_fields
    check (industry = 'home_services' or (service_area is null and request_summary is null)),
  constraint workspace_business_requests_appointment_preference
    check (
      preferred_appointment_at is null
      or (industry = 'private_clinic' and request_type = 'appointment_request')
    ),
  constraint workspace_business_requests_consent
    check (
      (consent_status = 'unknown' and consent_at is null and consent_text is null)
      or (consent_status = 'granted' and consent_at is not null and nullif(btrim(consent_text), '') is not null)
      or (consent_status = 'withdrawn' and consent_at is not null)
    ),
  constraint workspace_business_requests_run_workspace_fk
    foreign key (workflow_run_id, workspace_id)
    references public.workflow_runs(id, workspace_id)
    on delete set null (workflow_run_id)
);

create unique index if not exists workspace_business_requests_source_event_uidx
  on public.workspace_business_requests(workspace_id, source, source_event_id)
  where source_event_id is not null;
create index if not exists workspace_business_requests_workspace_created_idx
  on public.workspace_business_requests(workspace_id, created_at desc);
create index if not exists workspace_business_requests_workspace_status_idx
  on public.workspace_business_requests(workspace_id, status, updated_at desc);
create index if not exists workspace_business_requests_workspace_industry_idx
  on public.workspace_business_requests(workspace_id, industry, created_at desc);
create index if not exists workspace_business_requests_run_workspace_idx
  on public.workspace_business_requests(workflow_run_id, workspace_id)
  where workflow_run_id is not null;

alter table public.workspace_business_requests enable row level security;

create policy workspace_business_requests_select
  on public.workspace_business_requests for select to authenticated
  using (private.is_workspace_member(workspace_id));
create policy workspace_business_requests_insert
  on public.workspace_business_requests for insert to authenticated
  with check (
    private.is_workspace_member(workspace_id)
    and created_by = (select auth.uid())
  );
drop trigger if exists workspace_business_requests_set_updated_at
  on public.workspace_business_requests;
create trigger workspace_business_requests_set_updated_at
  before update on public.workspace_business_requests
  for each row execute function public.set_updated_at();

revoke all on public.workspace_business_requests from public, anon;
revoke insert, update, delete, truncate, references, trigger on public.workspace_business_requests from authenticated;
grant select on public.workspace_business_requests to authenticated;
-- Authenticated clients may create intake rows but cannot choose operational status,
-- link arbitrary workflow runs, or backdate created/updated timestamps.
grant insert (
  workspace_id, industry, request_type, source, source_event_id,
  customer_name, email, phone, contact_preference,
  consent_status, consent_at, consent_text, requested_service,
  service_area, request_summary, preferred_appointment_at, created_by
) on public.workspace_business_requests to authenticated;
grant all on public.workspace_business_requests to service_role;

comment on table public.workspace_business_requests is
  'Shared workspace-scoped intake and operational request record for Home Services and Private Clinics. Clinic rows intentionally contain no free-text clinical notes.';
comment on column public.workspace_business_requests.request_summary is
  'Optional Home Services job summary only. The industry constraint forbids this free-text field for Private Clinics.';
comment on column public.workspace_business_requests.preferred_appointment_at is
  'Requested appointment preference only; it is not a booking confirmation.';
