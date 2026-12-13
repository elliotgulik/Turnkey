-- Duet AI: instant lead intake.
--
-- A new lead is a jobs row with status 'new' (the booking page, Wix and Meta
-- paths all end there). This trigger posts a tiny notice to the Duet backend
-- the moment such a row is inserted, so the journey engine can measure, price
-- and draft the quote without a browser tab or a polling loop.
--
-- No customer data leaves Postgres: the body carries only business_id, job_id,
-- status and created_at. The backend reads the row itself with the service key
-- and checks the shared secret before doing anything.
--
-- Setup per business (SQL editor, service role):
--   insert into public.ai_lead_webhooks (business_id, url, secret)
--   values ('<business id>', 'https://<backend host>/api/ai/leads/webhook', '<random 32+ chars>');
create extension if not exists pg_net;

create table if not exists public.ai_lead_webhooks (
  business_id text primary key references public.businesses(id) on delete cascade,
  url text not null check (url ~ '^https://'),
  secret text not null check (length(secret) >= 32),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  last_sent_at timestamptz
);
alter table public.ai_lead_webhooks enable row level security;
-- Service role only. No policies on purpose: the secret must never be readable
-- through the Data API, even by an owner session.
revoke all on public.ai_lead_webhooks from public, anon, authenticated;

create or replace function public.duet_notify_new_lead()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  hook public.ai_lead_webhooks%rowtype;
begin
  if coalesce(new.status, 'new') <> 'new' then
    return new;
  end if;
  select * into hook from public.ai_lead_webhooks
   where business_id = new.business_id and enabled;
  if not found then
    return new;
  end if;
  begin
    perform net.http_post(
      url := hook.url,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'X-Duet-Webhook-Secret', hook.secret
      ),
      body := jsonb_build_object(
        'type', 'job.inserted',
        'business_id', new.business_id,
        'job_id', new.id,
        'status', new.status,
        'created_at', new.created_at
      ),
      timeout_milliseconds := 5000
    );
    update public.ai_lead_webhooks set last_sent_at = now() where business_id = new.business_id;
  exception when others then
    -- Never block a lead insert because the webhook failed; the two-minute
    -- journey worker still picks the lead up.
    raise warning 'duet_notify_new_lead: %', sqlerrm;
  end;
  return new;
end;
$$;

revoke all on function public.duet_notify_new_lead() from public, anon, authenticated;

drop trigger if exists duet_lead_inserted on public.jobs;
create trigger duet_lead_inserted
  after insert on public.jobs
  for each row execute function public.duet_notify_new_lead();
