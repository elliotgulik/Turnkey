-- Time on jobs from ServiceM8: check-in / check-out events (webhooks) and the
-- crew's last-known positions (polled from /staff.json while tracking is on).
-- Read-only facts for measuring how long jobs really take; nothing here sends
-- anything or changes ServiceM8.

create table if not exists public.ai_job_time_events (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  event text not null check (event in ('checked_in','checked_out','clocked_on','clocked_off','location','navigating')),
  job_uuid text,                 -- ServiceM8 job (null for clock and bare location events)
  staff_uuid text,               -- ServiceM8 staff member
  at timestamptz not null,       -- when it happened (ServiceM8's timestamp when given, else receipt)
  lat double precision,
  lng double precision,
  source text not null default 'webhook' check (source in ('webhook','poll','manual')),
  raw jsonb,                     -- the payload as received, for events whose shape we have not seen before
  created_at timestamptz not null default now()
);
create index if not exists ai_job_time_events_job on public.ai_job_time_events(business_id, job_uuid, at);
create index if not exists ai_job_time_events_staff on public.ai_job_time_events(business_id, staff_uuid, at desc);
-- One location row per staff member per ServiceM8 geo_timestamp: polling the same position twice stores it once.
create unique index if not exists ai_job_time_events_location_once on public.ai_job_time_events(business_id, staff_uuid, at) where event = 'location';

alter table public.ai_job_time_events enable row level security;
drop policy if exists ai_job_time_events_service on public.ai_job_time_events;
create policy ai_job_time_events_service on public.ai_job_time_events for all to service_role using (true) with check (true);
grant all on public.ai_job_time_events to service_role;
grant select on public.ai_job_time_events to authenticated;
drop policy if exists ai_tenant_read on public.ai_job_time_events;
create policy ai_tenant_read on public.ai_job_time_events for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));

-- Polling the crew's positions is off until an owner turns it on.
alter table public.ai_global_controls add column if not exists track_crew_location boolean not null default false;
