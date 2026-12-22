-- Radar's Automations screen: the automations that run outside Radar (Claude scheduled
-- tasks, ServiceM8's own automations). Radar cannot switch a Claude task itself, so each
-- row holds what the task is now (written when Claude syncs) and, in `desired`, the change
-- an owner asked for in Radar, which Claude applies at its next sync.
-- Written only by the backend (service role); owners and managers read their own rows.
begin;

create table if not exists public.ai_external_automations (
  business_id text not null references public.businesses(id) on delete cascade,
  source text not null check (source in ('claude_cloud','claude_local','servicem8','other')),
  id text not null,
  name text not null default '',
  description text,
  schedule text,                          -- cron expression, or empty for one-off
  schedule_text text,                     -- the schedule in plain words
  enabled boolean not null default true,
  status text,                            -- Active, Paused, Finished, Scheduled once
  last_run_at timestamptz,
  last_result text,
  next_run_at timestamptz,
  prompt text,                            -- the task's instructions
  url text,
  editable boolean not null default true, -- false: shown for reference, changed in its own system
  desired jsonb not null default '{}'::jsonb, -- {enabled, prompt, schedule, name} asked for in Radar, not yet applied
  desired_at timestamptz,
  desired_by uuid,
  synced_at timestamptz not null default now(),
  primary key (business_id, source, id)
);

alter table public.ai_external_automations enable row level security;
drop policy if exists ai_external_automations_service on public.ai_external_automations;
create policy ai_external_automations_service on public.ai_external_automations for all to service_role using (true) with check (true);
grant all on public.ai_external_automations to service_role;
grant select on public.ai_external_automations to authenticated;
drop policy if exists ai_tenant_read on public.ai_external_automations;
create policy ai_tenant_read on public.ai_external_automations for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));

commit;
