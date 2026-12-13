-- Duet AI, part 2: the end-to-end journey, bookings, property attributes,
-- validation data, staff profiles, spend tracking and live activation.
-- Same security posture as 20261213090000: RLS on, owner/manager read,
-- backend (service_role) writes.

-- ---------- global controls: live activation and limits ----------
alter table public.ai_global_controls
  add column if not exists live_actions_enabled boolean not null default false,
  add column if not exists activated_by uuid,
  add column if not exists activated_at timestamptz,
  add column if not exists activation_snapshot jsonb,
  add column if not exists sender_user_id uuid,
  add column if not exists monthly_spend_limit_nzd numeric not null default 60,
  add column if not exists escalation_rules jsonb not null default '{}'::jsonb;

alter table public.ai_approval_items add column if not exists journey_id uuid;
alter table public.ai_activity_log add column if not exists journey_id uuid;
create index if not exists ai_approval_items_journey on public.ai_approval_items(business_id, journey_id);
create index if not exists ai_activity_log_journey on public.ai_activity_log(business_id, journey_id, created_at desc);

-- ---------- journeys ----------
create table if not exists public.ai_journeys (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  state text not null default 'new' check (state in ('new','identified','awaiting_info','assessing','quoting','quote_sent','accepted','slots_offered','booking','confirmed','closed','escalated','failed','declined')),
  channel text not null default 'email',
  customer_id uuid,
  job_id uuid,
  quote_id text,
  thread_id text,
  email_address text,
  last_email_id uuid,
  waiting_on text check (waiting_on in ('customer','approval','system')),
  blocked_reason text,
  next_action_at timestamptz,
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ai_journeys_due on public.ai_journeys(business_id, next_action_at) where next_action_at is not null;
create index if not exists ai_journeys_thread on public.ai_journeys(business_id, thread_id);
create index if not exists ai_journeys_email on public.ai_journeys(business_id, email_address, state);
create index if not exists ai_journeys_customer on public.ai_journeys(business_id, customer_id);

-- ---------- bookings written to ServiceM8 ----------
-- The unique index on (business, staff, start) is the local reservation: two
-- concurrent journeys cannot hold the same crew member at the same start.
create table if not exists public.ai_bookings (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  journey_id uuid references public.ai_journeys(id) on delete set null,
  job_id uuid,
  customer_id uuid,
  staff_key text not null,                  -- 'servicem8:<uuid>' or 'user:<uuid>'
  start_utc timestamptz not null,
  end_utc timestamptz not null,
  status text not null default 'reserved' check (status in ('reserved','written','confirmed','cancelled','failed')),
  servicem8_job_uuid text,
  servicem8_activity_uuid text,
  idempotency_key text not null,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, idempotency_key)
);
create unique index if not exists ai_bookings_no_double_booking on public.ai_bookings(business_id, staff_key, start_utc) where status in ('reserved','written','confirmed');
create index if not exists ai_bookings_window on public.ai_bookings(business_id, start_utc, end_utc);

-- ---------- property attributes with evidence and uncertainty ----------
-- property_surfaces (part 1) holds the quantities Duet quotes from. This table
-- holds every assessed attribute: value, unit, status, source, capture date,
-- uncertainty, evidence and whether it is reliable for the requested service.
create table if not exists public.ai_property_attributes (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  measurement_id uuid references public.property_measurements(id) on delete cascade,
  attribute text not null,                  -- footprint_m2, perimeter_m, roof_footprint_m2, roof_surface_m2, wall_area_m2, storeys, roof_pitch_deg, driveway_m2, deck_m2, fence_m, fence_sides, windows_visible, access, slope, building_count, materials, ...
  value jsonb,                              -- number, string, or structured
  unit text,
  status text not null check (status in ('measured','inferred','customer_reported','unknown')),
  source text,                              -- linz_building_outlines, linz_lidar, linz_basemap_imagery, customer_photo, customer_answer, google_earth_extension, servicem8_history
  captured_at date,                         -- date of the underlying imagery/survey where known
  uncertainty jsonb,                        -- {low, high, pct, reason}
  evidence jsonb,                           -- {geojson, imageUrl, tileRef, photoIds, notes}
  reliable_for text[] not null default '{}',-- services this value is good enough for
  not_reliable_reason text,
  created_at timestamptz not null default now()
);
create index if not exists ai_property_attributes_lookup on public.ai_property_attributes(business_id, measurement_id, attribute);

alter table public.property_measurements
  add column if not exists journey_id uuid,
  add column if not exists linz_address_id text,
  add column if not exists parcel_id text,
  add column if not exists assessment jsonb,          -- summary: sources, match confidence, unknowns
  add column if not exists assessed_at timestamptz;

-- ---------- validation set and runs ----------
create table if not exists public.ai_validation_properties (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  address text not null,
  lat double precision, lng double precision,
  property_type text,                       -- single_storey, two_storey, split_level, obstructed, multi_building, difficult_access, unit
  split text not null check (split in ('development','evaluation')),
  truth jsonb not null,                     -- verified values: {perimeter_m, footprint_m2, driveway_m2, deck_m2, fence_m, storeys, windows, access, ...} each {value, source, verified_by, verified_at}
  source_job_id uuid,
  notes text,
  created_at timestamptz not null default now(),
  unique (business_id, address)
);
create table if not exists public.ai_validation_runs (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  split text not null,
  pipeline_version text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  sample_size integer not null default 0,
  report jsonb not null default '{}'::jsonb, -- per attribute: n, mae, mape, p90 error, bias; per property type; failures; price/duration impact; recommended tolerances
  created_by uuid
);

-- ---------- staff capability profiles (for scheduling) ----------
create table if not exists public.ai_staff_profiles (
  business_id text not null references public.businesses(id) on delete cascade,
  staff_key text not null,                  -- 'servicem8:<uuid>'
  display_name text,
  email text,
  skills text[] not null default '{house_wash,roof_treatment,driveway,deck,fence,gutter,windows,spider,solar}',
  independent boolean not null default false, -- may lead a job alone
  roof_certified boolean not null default false,
  has_vehicle boolean not null default true,
  active boolean not null default true,
  max_daily_minutes integer not null default 540,
  unavailable_days text[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (business_id, staff_key)
);

-- ---------- model spend ----------
create table if not exists public.ai_spend_log (
  id bigint generated always as identity primary key,
  business_id text not null references public.businesses(id) on delete cascade,
  purpose text not null,                    -- triage, draft, reply, vision
  model text,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  est_nzd numeric not null default 0,
  journey_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists ai_spend_log_month on public.ai_spend_log(business_id, created_at);

-- ---------- RLS ----------
do $$ declare t text; begin
  foreach t in array array['ai_journeys','ai_bookings','ai_property_attributes','ai_validation_properties','ai_validation_runs','ai_staff_profiles','ai_spend_log'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    execute format('drop policy if exists ai_tenant_read on public.%I', t);
    execute format('create policy ai_tenant_read on public.%I for select to authenticated using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in (''owner'',''manager''))', t);
  end loop;
end $$;
grant select on public.ai_journeys, public.ai_bookings, public.ai_property_attributes, public.ai_validation_properties, public.ai_validation_runs, public.ai_staff_profiles, public.ai_spend_log to authenticated;

-- ---------- activation RPC: one explicit owner decision, recorded ----------
create or replace function public.activate_ai_live_actions(p_business text, p_actor uuid, p_enabled boolean, p_snapshot jsonb)
returns public.ai_global_controls
language plpgsql security definer set search_path = public as $$
declare r public.ai_global_controls; role_ text;
begin
  select role into role_ from public.users where id = p_actor and business_id = p_business;
  if role_ is distinct from 'owner' then raise exception 'Only an owner can change live AI actions' using errcode = '42501'; end if;
  insert into public.ai_global_controls(business_id) values (p_business) on conflict (business_id) do nothing;
  update public.ai_global_controls
     set live_actions_enabled = p_enabled,
         activated_by = case when p_enabled then p_actor else activated_by end,
         activated_at = case when p_enabled then now() else activated_at end,
         activation_snapshot = case when p_enabled then p_snapshot else activation_snapshot end,
         updated_at = now()
   where business_id = p_business returning * into r;
  insert into public.ai_activity_log(business_id, automation, stage, outcome, actor, summary, detail)
  values (p_business, 'email_assistant', 'live_actions_changed', 'info', p_actor::text,
          case when p_enabled then 'Live autonomous actions switched ON by owner' else 'Live autonomous actions switched OFF' end, coalesce(p_snapshot, '{}'::jsonb));
  return r;
end $$;
revoke all on function public.activate_ai_live_actions(text, uuid, boolean, jsonb) from public, anon, authenticated;
grant execute on function public.activate_ai_live_actions(text, uuid, boolean, jsonb) to service_role;
