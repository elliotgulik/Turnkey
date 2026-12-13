-- Opt-in Nova cleanup only. No external API calls, deletes or repricing.
-- Existing pg_cron runs this hourly even while the backend/browser is asleep.
begin;
create schema if not exists turnkey_private;

-- Invalid/unknown sent dates fail closed. Resending restarts the 20-day clock.
create or replace function turnkey_private.quote_expiry_sent_at(d jsonb)
returns timestamptz language plpgsql stable set search_path=pg_catalog as $$
declare k text; v text; t timestamptz; latest timestamptz;
begin
  foreach k in array array['quoteSentAt','lastQuoteSentAt'] loop
    v:=nullif(d->>k,'');
    if v is null then continue; end if;
    if v ~ '^[0-9]+([.][0-9]+)?$' then t:=to_timestamp(v::double precision/1000);
    elsif v ~ '^\d{4}-\d{2}-\d{2}T' then t:=v::timestamptz;
    else return null; end if;
    if not isfinite(t) then return null; end if;
    latest:=greatest(latest,t);
  end loop;
  return latest;
exception when others then return null;
end $$;

create or replace function turnkey_private.expire_unanswered_quotes(p_business_id text)
returns integer language plpgsql security invoker set search_path=pg_catalog,public as $$
declare r record; expired integer:=0; at_ms bigint:=floor(extract(epoch from now())*1000);
begin
  if not exists(select 1 from public.businesses where id::text=p_business_id
    and pricing_config->'quoteExpiryAfter20Days'='true'::jsonb) then return 0; end if;
  -- Lock both quote and job, skipping concurrent accept/book/save transactions.
  -- Quotes shared by multiple jobs and ALL ServiceM8 links are conservative skips:
  -- a remote quote might already be accepted before the next reconciliation.
  for r in
    select j.id job_id,q.id quote_id,j.customer_id,c.email,
      turnkey_private.quote_expiry_sent_at(j.details) sent_at,
      coalesce(turnkey_private.quote_expiry_sent_at(jsonb_build_object('quoteSentAt',j.details->'quoteSentAt')),
        turnkey_private.quote_expiry_sent_at(j.details)) reply_since
    from public.quotes q join public.jobs j on j.quote_id=q.id::text and j.business_id=q.business_id
      join public.customers c on c.id=j.customer_id and c.business_id=j.business_id
    where q.business_id=p_business_id and q.status in ('sent','viewed')
      and q.lead_id=j.customer_id::text and j.status in ('quoted','followup')
      and turnkey_private.quote_expiry_sent_at(j.details)<=now()-interval '20 days'
      and j.scheduled_date is null
      and coalesce(j.details->>'clientResponded','false')='false'
      and not exists(select 1 from jsonb_each(coalesce(j.details,'{}')) e where e.key in
        ('approvedAt','acceptedAt','wonAt','paidAt','serviceM8Booking','serviceM8Status',
         'serviceM8JobUuid','serviceM8JobId','sm8_job_uuid','calendarStartAt') and e.value<>'null'::jsonb)
      and coalesce(j.details->>'importedFrom','')<>'servicem8'
      and not exists(select 1 from public.quote_versions v where v.business_id=p_business_id
        and v.quote_id=q.id and v.snapshot->>'accepted'='true')
      and not exists(select 1 from public.jobs other where other.business_id=p_business_id
        and other.quote_id=j.quote_id and other.id<>j.id)
      and not exists(select 1 from public.external_object_mappings m where m.business_id=p_business_id
        and m.object_type='job' and m.local_id=j.id::text)
      and not exists(select 1 from public.servicem8_object_map m where m.business_id=p_business_id
        and m.local_type='job' and m.local_id=j.id and m.sm8_type='job')
      and not exists(select 1 from public.servicem8_handoffs h where h.business_id=p_business_id and h.job_id=j.id)
      and not exists(select 1 from public.integration_tasks t where t.business_id=p_business_id
        and t.kind='handoff' and t.payload->>'jobId'=j.id::text)
    order by q.id limit 200 for update of q,j skip locked
  loop
    -- Current persisted inbound messages/questions protect the customer even
    -- when customer_id was absent at mailbox sync (match the exact From email).
    if exists(select 1 from public.emails e where e.business_id=p_business_id and e.direction='received'
      and e.sent_at>=r.reply_since and (e.customer_id=r.customer_id or
        lower(trim(coalesce(substring(e.from_address from '<([^>]+)>'),e.from_address)))=lower(trim(r.email))))
      or exists(select 1 from public.activity_log a where a.business_id=p_business_id
        and a.customer_id=r.customer_id and a.created_at>=r.reply_since
        and (a.type in ('email_received','customer_question') or
          a.detail->>'action'='question' or a.summary like 'Customer asked a question about their quote:%')) then continue; end if;
    -- Cancel job first so the existing decline trigger does not append a second
    -- history event or replace the explicit automatic-expiry reason.
    update public.jobs set status='cancelled',details=coalesce(details,'{}'::jsonb)||jsonb_build_object(
      'lostAt',at_ms,'lostReason','No reply or acceptance within 20 days of quote sent',
      'quoteAutoCancelledAt',at_ms,'nextFollowUpAt',null,
      'salesHistory',(case when jsonb_typeof(details->'salesHistory')='array' then details->'salesHistory' else '[]'::jsonb end)||
        jsonb_build_array(jsonb_build_object('at',at_ms,'to','lost','label','Quote expired after 20 days','automatic',true)))
      where id=r.job_id and business_id=p_business_id;
    update public.quotes set status='declined' where id=r.quote_id and business_id=p_business_id;
    expired:=expired+1;
  end loop;
  return expired;
end $$;

-- A stale public acceptance link must not reopen an automatically expired job.
create or replace function turnkey_private.guard_expired_quote_acceptance()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  if new.status='accepted' and old.status<>'accepted' and exists(select 1 from public.jobs j
    where j.business_id=old.business_id and j.quote_id=old.id::text
      and j.details->>'quoteAutoCancelledAt' is not null) then
    raise exception 'This quote expired after 20 days without a reply. Request a new quote.';
  end if;
  return new;
end $$;
drop trigger if exists a_guard_expired_quote_acceptance on public.quotes;
create trigger a_guard_expired_quote_acceptance before update of status on public.quotes
for each row execute function turnkey_private.guard_expired_quote_acceptance();
revoke all on function turnkey_private.quote_expiry_sent_at(jsonb),
  turnkey_private.expire_unanswered_quotes(text),turnkey_private.guard_expired_quote_acceptance()
  from public,anon,authenticated;
grant usage on schema turnkey_private to service_role;
grant execute on function turnkey_private.quote_expiry_sent_at(jsonb),
  turnkey_private.expire_unanswered_quotes(text),turnkey_private.guard_expired_quote_acceptance() to service_role;

-- Do not change other businesses or overwrite an existing explicit opt-out.
update public.businesses set pricing_config=coalesce(pricing_config,'{}'::jsonb)||'{"quoteExpiryAfter20Days":true}'::jsonb
where id::text='041e386f-beeb-4dd8-a515-e4293629a921'
  and not(coalesce(pricing_config,'{}'::jsonb)?'quoteExpiryAfter20Days');

-- cron is already installed by 20261031230231; named registration is idempotent.
select cron.schedule('turnkey-nova-unanswered-quote-expiry','17 * * * *',
  $job$select turnkey_private.expire_unanswered_quotes('041e386f-beeb-4dd8-a515-e4293629a921');$job$);
commit;
