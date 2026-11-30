-- Per-person first openings are server timed and cannot rewrite accepted quotes.
create table if not exists public.lead_open_events (
 id uuid primary key default gen_random_uuid(),
 business_id text not null,
 job_id uuid not null references public.jobs(id) on delete cascade,
 user_id uuid not null, -- retain accountability if a staff profile is later removed
 employee_name text not null,
 opened_at timestamptz not null default clock_timestamp(),
 unique(business_id,job_id,user_id)
);
create index if not exists lead_open_events_business_opened_idx on public.lead_open_events(business_id,opened_at);
alter table public.lead_open_events enable row level security;
revoke all on public.lead_open_events from public,anon,authenticated;
grant select,insert on public.lead_open_events to service_role;
