-- Duet AI automation: settings, kill switches, approval inbox, activity/audit,
-- email triage, property measurements, ML training records, model registry
-- and prediction outcomes.
--
-- Additive only: no existing table, row or policy is changed.
-- Tenant users may READ their own business's rows. All writes go through the
-- trusted backend (service role), which resolves the business from the
-- verified session and applies policy checks before inserting.

-- ===== Settings and kill switches =====
create table if not exists public.ai_global_controls (
 business_id text primary key references public.businesses(id),
 emergency_stop boolean not null default false,
 emergency_stop_reason text,
 emergency_stop_at timestamptz,
 emergency_stop_by uuid references public.users(id),
 target_margin numeric(5,4) not null default 0.55 check(target_margin >= 0 and target_margin < 0.95),
 shadow_mode boolean not null default true,
 updated_at timestamptz not null default now()
);

create table if not exists public.ai_automation_settings (
 business_id text not null references public.businesses(id),
 automation text not null check(automation in (
  'email_assistant','auto_booking','property_measurement','duration_prediction',
  'quote_generation','quote_followups','schedule_optimisation','ml_training')),
 enabled boolean not null default false,
 mode text not null default 'draft' check(mode in ('draft','assisted','autonomous')),
 -- Explicit opt-in before autonomous mode can be chosen in the UI.
 autonomous_unlocked boolean not null default false,
 rules jsonb not null default '{}'::jsonb,
 updated_by uuid references public.users(id),
 updated_at timestamptz not null default now(),
 primary key(business_id, automation),
 check(mode <> 'autonomous' or autonomous_unlocked)
);

-- ===== Activity / audit log (append-only from the backend) =====
create table if not exists public.ai_activity_log (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 automation text not null,
 stage text not null,                -- e.g. email_received, classified, quote_generated, booking_created
 outcome text not null default 'info' check(outcome in ('info','success','skipped','escalated','failed')),
 customer_id uuid,
 job_id text,
 email_id uuid,
 approval_id uuid,
 actor text not null default 'system', -- 'system' or a user id
 summary text not null,
 detail jsonb not null default '{}'::jsonb,
 created_at timestamptz not null default now()
);
create index if not exists ai_activity_business_time on public.ai_activity_log(business_id, created_at desc);
create index if not exists ai_activity_business_job on public.ai_activity_log(business_id, job_id) where job_id is not null;

-- ===== Approval inbox =====
create table if not exists public.ai_approval_items (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 kind text not null check(kind in (
  'email_draft','booking_proposal','quote','measurement','pricing_anomaly',
  'schedule_conflict','complaint','failed_automation')),
 automation text not null,
 idempotency_key text not null,
 status text not null default 'pending' check(status in ('pending','approved','edited','rejected','regenerating','executed','failed','expired')),
 priority text not null default 'normal' check(priority in ('low','normal','high','urgent')),
 title text not null,
 reason text,                       -- why it needs a human
 confidence numeric(4,3) check(confidence is null or (confidence >= 0 and confidence <= 1)),
 customer_id uuid,
 job_id text,
 email_id uuid,
 payload jsonb not null,            -- the proposal (draft text, quote lines, slots ...)
 edited_payload jsonb,
 decision_note text,
 decided_by uuid references public.users(id),
 decided_at timestamptz,
 executed_at timestamptz,
 execution_result jsonb,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 unique(business_id, idempotency_key)
);
create index if not exists ai_approvals_pending on public.ai_approval_items(business_id, status, created_at desc);

-- ===== Email triage =====
create table if not exists public.ai_email_triage (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 email_id uuid not null,
 category text not null check(category in (
  'new_enquiry','quote_request','quote_acceptance','booking_request','reschedule_request',
  'cancellation','pricing_question','service_question','complaint','payment_enquiry',
  'general','spam')),
 confidence numeric(4,3) not null check(confidence >= 0 and confidence <= 1),
 extracted jsonb not null default '{}'::jsonb,
 missing_fields text[] not null default '{}',
 escalation_reasons text[] not null default '{}',
 injection_suspected boolean not null default false,
 model text not null,
 prompt_version text not null,
 created_at timestamptz not null default now(),
 unique(business_id, email_id, prompt_version)
);

-- ===== Property measurements =====
create table if not exists public.property_measurements (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 customer_id uuid,
 address text not null,
 lat double precision,
 lng double precision,
 storeys smallint check(storeys is null or storeys between 1 and 6),
 roof_complexity text check(roof_complexity is null or roof_complexity in ('simple','moderate','complex')),
 access text check(access is null or access in ('easy','standard','hard')),
 slope text check(slope is null or slope in ('flat','moderate','steep')),
 notes text,
 created_by uuid references public.users(id),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create index if not exists property_measurements_address on public.property_measurements(business_id, lower(address));

create table if not exists public.property_surfaces (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 measurement_id uuid not null references public.property_measurements(id) on delete cascade,
 surface text not null check(surface in (
  'building_footprint','wall','roof','driveway','path','deck','fence','gutter',
  'window','detached_building','patio','other')),
 service text,                      -- service this surface is measured for
 quantity numeric(12,2),
 unit text not null check(unit in ('m2','m','count')),
 -- Never present estimated values as measured ones.
 provenance text not null check(provenance in ('measured','estimated','unknown')),
 source text not null check(source in ('manual_map','manual_google','linz_outline','council_gis','derived','ai_outline','site_visit','customer')),
 geometry jsonb,                    -- GeoJSON (Polygon / LineString), WGS84
 verified_by uuid references public.users(id),
 verified_at timestamptz,
 training_permitted boolean not null default false,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 check(provenance <> 'unknown' or quantity is null)
);
create index if not exists property_surfaces_measurement on public.property_surfaces(measurement_id);

-- ===== ML: training records, model registry, predictions =====
create table if not exists public.ml_training_records (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 dataset text not null check(dataset in ('duration','pricing')),
 source text not null,              -- servicem8, duet_work_log, duet_quote
 source_ref text not null,          -- external id (job uuid / quote id + line)
 occurred_at timestamptz not null,
 service text not null,
 features jsonb not null,           -- de-identified features only (no names, emails, phones)
 target jsonb not null,             -- e.g. {"labour_min":..,"elapsed_min":..} or {"price_ex_gst":..}
 reliability text not null check(reliability in ('verified','unverified','excluded')),
 quality_flags text[] not null default '{}',
 review_status text not null default 'none' check(review_status in ('none','needs_review','reviewed')),
 corrected_by uuid references public.users(id),
 corrected_at timestamptz,
 imported_at timestamptz not null default now(),
 unique(business_id, dataset, source, source_ref)
);
create index if not exists ml_training_dataset on public.ml_training_records(business_id, dataset, reliability, occurred_at);

create table if not exists public.ml_model_versions (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 model_kind text not null check(model_kind in ('duration','pricing','acceptance')),
 version integer not null,
 algorithm text not null,
 status text not null default 'candidate' check(status in ('candidate','active','retired','rejected')),
 params jsonb not null,             -- fitted coefficients / rates; fully reproducible
 metrics jsonb not null,            -- holdout metrics
 train_count integer not null,
 holdout_count integer not null,
 trained_through timestamptz,
 promoted_at timestamptz,
 promoted_by text,
 notes text,
 created_at timestamptz not null default now(),
 unique(business_id, model_kind, version)
);
create unique index if not exists ml_one_active_model on public.ml_model_versions(business_id, model_kind) where status = 'active';

create table if not exists public.ml_predictions (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 model_version_id uuid references public.ml_model_versions(id),
 model_kind text not null,
 job_id text,
 quote_ref text,
 inputs jsonb not null,
 prediction jsonb not null,
 actual jsonb,
 error_minutes numeric,
 error_pct numeric,
 discrepancy_causes text[] not null default '{}',
 created_at timestamptz not null default now(),
 resolved_at timestamptz
);
create index if not exists ml_predictions_business on public.ml_predictions(business_id, model_kind, created_at desc);

-- ===== Manual pricing adjustments =====
create table if not exists public.ai_quote_adjustments (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 quote_ref text not null,
 recommended_ex_gst numeric(12,2) not null,
 final_ex_gst numeric(12,2) not null,
 minimum_ex_gst numeric(12,2) not null,
 reason text,
 adjusted_by uuid references public.users(id),
 created_at timestamptz not null default now()
);

-- ===== Row-level security =====
do $$ declare t text; begin
 foreach t in array array['ai_global_controls','ai_automation_settings','ai_activity_log','ai_approval_items',
   'ai_email_triage','property_measurements','property_surfaces','ml_training_records','ml_model_versions',
   'ml_predictions','ai_quote_adjustments'] loop
  execute format('alter table public.%I enable row level security', t);
  execute format('revoke all on public.%I from public, anon, authenticated', t);
  execute format('grant all on public.%I to service_role', t);
 end loop;
 -- Owners and managers can read AI state for their own business. Employees cannot.
 foreach t in array array['ai_global_controls','ai_automation_settings','ai_activity_log','ai_approval_items',
   'property_measurements','property_surfaces','ml_model_versions','ml_predictions'] loop
  execute format('grant select on public.%I to authenticated', t);
  execute format('drop policy if exists ai_tenant_read on public.%I', t);
  execute format('create policy ai_tenant_read on public.%I for select to authenticated using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in (''owner'',''manager''))', t);
 end loop;
end $$;
-- ai_email_triage, ml_training_records and ai_quote_adjustments contain
-- extracted customer details or commercially sensitive data: backend only.

-- Atomic approval decision: only a pending item can move, exactly once.
create or replace function public.decide_ai_approval(p_business text, p_id uuid, p_actor uuid, p_status text, p_edited jsonb, p_note text)
returns public.ai_approval_items language plpgsql security invoker set search_path = '' as $$
declare r public.ai_approval_items;
begin
 if p_status not in ('approved','edited','rejected','regenerating') then raise exception 'Invalid decision'; end if;
 update public.ai_approval_items
    set status = p_status, edited_payload = coalesce(p_edited, edited_payload), decision_note = p_note,
        decided_by = p_actor, decided_at = now(), updated_at = now()
  where id = p_id and business_id = p_business and status = 'pending'
  returning * into r;
 if r.id is null then raise exception 'Approval item is no longer pending' using errcode = 'P0002'; end if;
 insert into public.ai_activity_log(business_id, automation, stage, outcome, approval_id, actor, summary, customer_id, job_id, email_id)
 values (p_business, r.automation, 'approval_' || p_status, case when p_status = 'rejected' then 'skipped' else 'success' end,
         r.id, p_actor::text, r.title || ' — ' || p_status, r.customer_id, r.job_id, r.email_id);
 return r;
end $$;
revoke all on function public.decide_ai_approval(text, uuid, uuid, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.decide_ai_approval(text, uuid, uuid, text, jsonb, text) to service_role;

-- Promote a model version atomically (retires the previous active version).
create or replace function public.promote_ml_model(p_business text, p_id uuid, p_actor text)
returns public.ml_model_versions language plpgsql security invoker set search_path = '' as $$
declare m public.ml_model_versions;
begin
 select * into m from public.ml_model_versions where id = p_id and business_id = p_business for update;
 if m.id is null then raise exception 'Model version not found'; end if;
 if m.status not in ('candidate','retired') then raise exception 'Only candidate or retired versions can be promoted'; end if;
 update public.ml_model_versions set status = 'retired' where business_id = p_business and model_kind = m.model_kind and status = 'active';
 update public.ml_model_versions set status = 'active', promoted_at = now(), promoted_by = p_actor where id = p_id returning * into m;
 insert into public.ai_activity_log(business_id, automation, stage, outcome, actor, summary, detail)
 values (p_business, 'ml_training', 'model_promoted', 'success', p_actor,
         m.model_kind || ' model v' || m.version || ' (' || m.algorithm || ') activated', jsonb_build_object('model_id', m.id));
 return m;
end $$;
revoke all on function public.promote_ml_model(text, uuid, text) from public, anon, authenticated;
grant execute on function public.promote_ml_model(text, uuid, text) to service_role;
