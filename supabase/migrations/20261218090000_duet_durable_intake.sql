-- Duet AI: durable, event-driven lead intake.
--
-- Before this migration a lead only became a job (and only reached Duet) when a
-- signed-in CRM tab polled /api/leads/pending and converted it in the browser.
-- Now every intake path writes an outbox row IN THE SAME TRANSACTION as the lead
-- or job itself, so a crash can never leave a saved lead without its task, and
-- the backend worker processes the outbox with atomic claims and leases.
--
--   public.leads  (booking page, Wix, Meta webhook, Meta background sync)  ─┐
--   public.jobs   (manual creation in the CRM, status 'new')               ─┴─> ai_lead_events ─> worker
--
-- Origins: 'live' is a fresh enquiry; 'import' is a historical import or
-- backfill (never contacted automatically); 'sync' is a row that mirrors a lead
-- already evented (the CRM converting an intake lead) and is skipped.

-- ---------- outbox ----------
create table if not exists public.ai_lead_events (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  type text not null default 'lead.created',
  source_table text not null check (source_table in ('leads','jobs')),
  source_id text not null,                       -- leads.id or jobs.id as text
  lead_id bigint,                                -- when source_table = 'leads'
  job_id uuid,                                   -- the jobs row, once known
  origin text not null check (origin in ('live','import','sync','backfill')),
  source text,                                   -- booking, wix, meta, manual, ...
  payload jsonb not null default '{}'::jsonb,    -- ids only; the worker reads the rows itself
  state text not null default 'pending' check (state in ('pending','running','succeeded','failed','skipped')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_until timestamptz,
  lease_token uuid,
  last_error text,
  skip_reason text,
  journey_id uuid,
  source_created_at timestamptz not null default now(),   -- when the lead/job row was saved
  started_at timestamptz,                                 -- first time a worker claimed it
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (business_id, source_table, source_id)
);
create index if not exists ai_lead_events_due on public.ai_lead_events(state, next_attempt_at) where state in ('pending','failed','running');
create index if not exists ai_lead_events_business on public.ai_lead_events(business_id, created_at desc);

-- ---------- worker heartbeats ----------
create table if not exists public.ai_worker_heartbeats (
  worker_id text primary key,
  host text,
  pid integer,
  version text,
  started_at timestamptz not null default now(),
  last_beat_at timestamptz not null default now(),
  stats jsonb not null default '{}'::jsonb
);

-- ---------- journeys: leases for multi-instance ticks, timings ----------
alter table public.ai_journeys
  add column if not exists lease_until timestamptz,
  add column if not exists lease_token uuid,
  add column if not exists lead_event_id uuid,
  add column if not exists timings jsonb not null default '{}'::jsonb;

-- ---------- storey evaluation labels ----------
-- Verified storey facts for real Nova properties. The original prediction is
-- preserved on the row so errors can be measured; `split` keeps a holdout.
create table if not exists public.ai_storey_labels (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  address text not null,
  property_key text,
  lat double precision, lng double precision,
  property_type text,                         -- single_storey, two_storey, three_plus, split_level, sloping, obstructed, multi_building, unit
  split text not null default 'development' check (split in ('development','holdout')),
  truth jsonb not null,                       -- {classification, elevations:{front,rear,left,right}, maxExposedLevels, difficultAccess[], notes}
  truth_source text not null check (truth_source in ('crew_verified','staff_verified','customer_reported','staff_quote_description')),
  verified_by uuid, verified_at timestamptz,
  prediction jsonb,                           -- the assessment made before verification, untouched afterwards
  source_job_id uuid,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, address)
);

-- ---------- RLS ----------
do $$ declare t text; begin
 foreach t in array array['ai_lead_events','ai_worker_heartbeats','ai_storey_labels'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from public, anon, authenticated', t);
  execute format('grant all on public.%I to service_role', t);
 end loop;
 foreach t in array array['ai_lead_events','ai_storey_labels'] loop
  execute format('grant select on public.%I to authenticated', t);
  execute format('drop policy if exists ai_tenant_read on public.%I', t);
  execute format('create policy ai_tenant_read on public.%I for select to authenticated using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in (''owner'',''manager''))', t);
 end loop;
end $$;

-- ---------- outbox writers ----------
-- Best-effort wake of the backend: the outbox row is the durable record; this
-- only shortens the wait until the next poll. Never raises.
create or replace function public.duet_wake_backend(p_business text, p_event uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare hook public.ai_lead_webhooks%rowtype;
begin
  select * into hook from public.ai_lead_webhooks where business_id = p_business and enabled;
  if not found then return; end if;
  begin
    perform net.http_post(
      url := hook.url,
      headers := jsonb_build_object('Content-Type', 'application/json', 'X-Duet-Webhook-Secret', hook.secret),
      body := jsonb_build_object('type', 'lead_event.created', 'business_id', p_business, 'event_id', p_event),
      timeout_milliseconds := 5000);
    update public.ai_lead_webhooks set last_sent_at = now() where business_id = p_business;
  exception when others then
    raise warning 'duet_wake_backend: %', sqlerrm;
  end;
end $$;
revoke all on function public.duet_wake_backend(text, uuid) from public, anon, authenticated;

-- leads: every external intake path (booking page, Wix, Meta webhook and sync).
create or replace function public.duet_lead_outbox()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare ev uuid; org text; src text;
begin
  if new.business_id is null then return new; end if;
  if coalesce(new.payload->>'testLeadArchivedAt', '') <> '' then return new; end if;
  org := case when coalesce(new.payload->>'historicalImport', 'false') = 'true' then 'import' else 'live' end;
  src := lower(coalesce(new.source, new.payload->>'source', new.payload->'customer'->>'source', 'booking'));
  insert into public.ai_lead_events (business_id, source_table, source_id, lead_id, origin, source, payload, source_created_at)
  values (new.business_id, 'leads', new.id::text, new.id, org, src,
          jsonb_build_object('external_id', new.external_id, 'submitted_at', new.payload->'submittedAt'), new.created_at)
  on conflict (business_id, source_table, source_id) do nothing
  returning id into ev;
  if ev is not null and org = 'live' then perform public.duet_wake_backend(new.business_id, ev); end if;
  return new;
end $$;
revoke all on function public.duet_lead_outbox() from public, anon, authenticated;
drop trigger if exists duet_lead_outbox on public.leads;
create trigger duet_lead_outbox after insert on public.leads for each row execute function public.duet_lead_outbox();

-- jobs: a lead created by hand in the CRM. Rows that mirror an evented intake
-- lead (externalId 'intake:<lead id>'), Duet's own quotes and historical imports
-- never start a live journey.
create or replace function public.duet_notify_new_lead()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare ev uuid; org text; d jsonb;
begin
  if coalesce(new.status, 'new') <> 'new' then return new; end if;
  d := coalesce(new.details, '{}'::jsonb);
  if d->>'source' = 'duet_ai' or d ? 'duetJourneyId' or d->>'duetConverted' = 'true' then return new; end if;
  org := case
    when coalesce(d->>'historicalImport', 'false') = 'true' then 'import'
    when coalesce(d->>'externalId', '') like 'intake:%' then 'sync'
    when d->>'importedFrom' is not null then 'import'
    else 'live' end;
  insert into public.ai_lead_events (business_id, source_table, source_id, job_id, origin, source, payload, source_created_at)
  values (new.business_id, 'jobs', new.id::text, new.id, org, lower(coalesce(d->>'externalSource', d->>'source', 'manual')),
          jsonb_build_object('external_id', d->>'externalId'), new.created_at)
  on conflict (business_id, source_table, source_id) do nothing
  returning id into ev;
  if ev is not null and org = 'live' then perform public.duet_wake_backend(new.business_id, ev); end if;
  return new;
end $$;
revoke all on function public.duet_notify_new_lead() from public, anon, authenticated;
drop trigger if exists duet_lead_inserted on public.jobs;
create trigger duet_lead_inserted after insert on public.jobs for each row execute function public.duet_notify_new_lead();

-- ---------- atomic claims ----------
-- Pending or failed-and-due events, plus running events whose lease expired
-- (a worker died mid-task). SKIP LOCKED keeps several backend instances safe.
create or replace function public.claim_ai_lead_events(p_limit integer default 5)
returns setof public.ai_lead_events language sql security definer set search_path = public as $$
  update public.ai_lead_events e
     set state = 'running', attempts = e.attempts + 1, lease_until = now() + interval '5 minutes',
         lease_token = gen_random_uuid(), started_at = coalesce(e.started_at, now())
   where e.id in (
     select id from public.ai_lead_events
      where ((state in ('pending','failed') and next_attempt_at <= now()) or (state = 'running' and lease_until < now()))
        and attempts < 10
      order by case origin when 'live' then 0 else 1 end, created_at
      for update skip locked
      limit greatest(1, least(p_limit, 50)))
  returning *;
$$;
revoke all on function public.claim_ai_lead_events(integer) from public, anon, authenticated;
grant execute on function public.claim_ai_lead_events(integer) to service_role;

create or replace function public.claim_due_journeys(p_business text, p_limit integer default 20)
returns setof public.ai_journeys language sql security definer set search_path = public as $$
  update public.ai_journeys j
     set lease_until = now() + interval '5 minutes', lease_token = gen_random_uuid()
   where j.id in (
     select id from public.ai_journeys
      where business_id = p_business and next_action_at is not null and next_action_at <= now()
        and waiting_on is distinct from 'approval'
        and (lease_until is null or lease_until < now())
      order by next_action_at
      for update skip locked
      limit greatest(1, least(p_limit, 100)))
  returning *;
$$;
revoke all on function public.claim_due_journeys(text, integer) from public, anon, authenticated;
grant execute on function public.claim_due_journeys(text, integer) to service_role;

-- A CRM tab must not convert a lead the worker already holds or finished.
-- getPendingLeads filters on this view-style helper.
create or replace function public.duet_lead_held(p_lead bigint)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.ai_lead_events where source_table = 'leads' and lead_id = p_lead
                   and (state in ('succeeded') or (state = 'running' and lease_until > now())));
$$;
revoke all on function public.duet_lead_held(bigint) from public, anon, authenticated;
grant execute on function public.duet_lead_held(bigint) to service_role;
