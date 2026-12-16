-- One row per inbound ServiceM8 job email Radar has looked at, so each reply is
-- answered exactly once (ai/quoteReplies.js).

create table if not exists public.ai_quote_replies (
  business_id text not null references public.businesses(id) on delete cascade,
  email_uuid text not null,          -- ServiceM8 /email.json record
  job_uuid text,
  from_email text,
  received_at text,                  -- ServiceM8 account-local timestamp as given
  job_status text,
  kind text not null,                -- decline | accept | objection | question | other | auto_reply | not_quote | pending | error
  action text,                       -- marked_unsuccessful | accepted | objection:<key> | hot_lead | ignored | …
  status text,                       -- sent | approval | blocked
  handled_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (business_id, email_uuid)
);
alter table public.ai_quote_replies enable row level security;
drop policy if exists ai_quote_replies_service on public.ai_quote_replies;
create policy ai_quote_replies_service on public.ai_quote_replies for all to service_role using (true) with check (true);
grant all on public.ai_quote_replies to service_role;
grant select on public.ai_quote_replies to authenticated;
drop policy if exists ai_tenant_read on public.ai_quote_replies;
create policy ai_tenant_read on public.ai_quote_replies for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));
