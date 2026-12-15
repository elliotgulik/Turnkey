-- Duet without paid AI: editable message templates and secure clarification /
-- slot-selection forms. Nothing here changes existing tables.

create table if not exists public.ai_message_templates (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  kind text not null check (kind in ('acknowledgement','questions','nudge','quote','slots','confirmation','reschedule','intake_link')),
  subject text not null,
  body text not null,
  enabled boolean not null default true,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (business_id, kind)
);
alter table public.ai_message_templates enable row level security;
drop policy if exists ai_message_templates_service on public.ai_message_templates;
create policy ai_message_templates_service on public.ai_message_templates for all to service_role using (true) with check (true);
grant all on public.ai_message_templates to service_role;
grant select on public.ai_message_templates to authenticated;
drop policy if exists ai_tenant_read on public.ai_message_templates;
create policy ai_tenant_read on public.ai_message_templates for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));

-- One row per form Duet sends a customer: the exact fields asked, the answers
-- given once, and an expiry. The token is the only credential; it is random,
-- single-use and bound to one journey.
create table if not exists public.ai_clarifications (
  token text primary key,
  business_id uuid not null references public.businesses(id) on delete cascade,
  journey_id uuid not null references public.ai_journeys(id) on delete cascade,
  purpose text not null check (purpose in ('details','slots')),
  fields jsonb not null default '[]'::jsonb,
  answers jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  answered_at timestamptz
);
create index if not exists ai_clarifications_journey on public.ai_clarifications(journey_id, created_at desc);
alter table public.ai_clarifications enable row level security;
drop policy if exists ai_clarifications_service on public.ai_clarifications;
create policy ai_clarifications_service on public.ai_clarifications for all to service_role using (true) with check (true);
grant all on public.ai_clarifications to service_role;
-- No anon or authenticated policy: the public page talks to the backend, which holds the service key.
