-- Radar learns from every correction: an owner's edit or rejection, a price changed
-- on a quote Radar sent, or a staff follow-up after Radar's reply. Each becomes a
-- lesson with the reason (the owner's note, or Radar's inferred reason, marked so).
begin;
create table if not exists public.ai_lessons (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  source text not null,               -- approval_edit | approval_reject | quote_price | staff_followup | owner
  source_ref text not null,           -- approval id, ServiceM8 job/email uuid: one lesson per correction
  kind text not null,                 -- reply | quote | booking | general
  service text,                       -- for price lessons: the service corrected
  title text not null,
  before_text text,
  after_text text,
  why text,
  why_source text not null default 'inferred', -- owner | inferred | unknown
  rule text,                          -- the general rule to apply next time
  ratio numeric,                      -- price lessons: corrected / Radar price
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, source, source_ref)
);
create index if not exists ai_lessons_business_kind on public.ai_lessons (business_id, kind, created_at desc);
alter table public.ai_lessons enable row level security;
drop policy if exists ai_lessons_service on public.ai_lessons;
create policy ai_lessons_service on public.ai_lessons for all to service_role using (true) with check (true);
grant all on public.ai_lessons to service_role;
grant select on public.ai_lessons to authenticated;
drop policy if exists ai_tenant_read on public.ai_lessons;
create policy ai_tenant_read on public.ai_lessons for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));
commit;
