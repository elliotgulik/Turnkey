-- Duet AI: one-call quote-and-transfer workflow with checkpoints, and a
-- reusable property assessment cache keyed by a canonical property id.
-- Same security posture as 20261213090000: RLS on, owner/manager read,
-- backend (service_role) writes. Pricing is never stored here: an assessment
-- holds measurements and evidence only, and every run prices from the
-- business's current pricing_config.

-- ---------- property assessment cache ----------
create table if not exists public.ai_property_assessments (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  property_key text not null,                 -- canonical id: linz:<address_id> or addr:<normalised address>
  address text not null,
  lat double precision,
  lng double precision,
  linz_address_id text,
  parcel_id text,
  measurement_id uuid references public.property_measurements(id) on delete set null,
  attributes jsonb not null default '{}'::jsonb,   -- per-attribute value, status, source, uncertainty
  quantities jsonb not null default '{}'::jsonb,   -- per-service measured quantity (no prices)
  scope_services text[] not null default '{}',     -- services the quantities cover
  sources text[] not null default '{}',
  measurement_source text not null,                -- linz_building_outlines | arcgis_linz_outlines | osm_overpass | google_earth_trace | customer | manual
  imagery_date date,                               -- capture date of the outline / imagery used
  evidence_hash text not null,                     -- hash of the outline geometry + inputs the assessment was built from
  confidence numeric check (confidence is null or (confidence >= 0 and confidence <= 1)),
  verified_at timestamptz,                         -- a person confirmed the measurement (site visit, Google Earth check)
  verified_by uuid references public.users(id),
  superseded_at timestamptz,                       -- set when the property, scope or evidence changed
  superseded_reason text,
  created_at timestamptz not null default now()
);
create index if not exists ai_property_assessments_key on public.ai_property_assessments(business_id, property_key, created_at desc) where superseded_at is null;

-- ---------- quote workflow runs (checkpoints) ----------
create table if not exists public.ai_quote_runs (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  job_id uuid not null,
  status text not null default 'running' check (status in ('running','needs_input','failed','succeeded')),
  stage text not null default 'load',          -- the stage in progress or the one that stopped the run
  checkpoints jsonb not null default '{}'::jsonb,  -- completed stages with their results; retries resume from here
  needs jsonb,                                  -- what a person must supply before the run can continue
  timings jsonb not null default '{}'::jsonb,   -- per-stage ms and external request counts
  result jsonb not null default '{}'::jsonb,    -- quoteSaved / transferQueued / transferVerified / customerMessageSent
  error text,
  attempts integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- One live run per job: a retry resumes the existing run instead of starting a second one.
create unique index if not exists ai_quote_runs_live on public.ai_quote_runs(business_id, job_id) where status in ('running','needs_input');
create index if not exists ai_quote_runs_job on public.ai_quote_runs(business_id, job_id, created_at desc);

-- ---------- row-level security ----------
do $$ declare t text; begin
 foreach t in array array['ai_property_assessments','ai_quote_runs'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from public, anon, authenticated', t);
  execute format('grant all on public.%I to service_role', t);
  execute format('grant select on public.%I to authenticated', t);
  execute format('drop policy if exists ai_tenant_read on public.%I', t);
  execute format('create policy ai_tenant_read on public.%I for select to authenticated using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in (''owner'',''manager''))', t);
 end loop;
end $$;
