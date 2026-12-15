-- Preserve the verified milestone when an older open browser autosaves.
create or replace function public.guard_servicem8_quote_audit()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  -- Clients that have loaded the marker can deliberately change pipeline stage.
  if jsonb_typeof(old.details->'serviceM8QuoteAudit')='object'
     and new.details->'serviceM8QuoteAudit' is distinct from old.details->'serviceM8QuoteAudit' then
    if old.status='quoted' and new.status in ('new','contacted','qualified','quoting')
       and new.quote_id is not distinct from old.quote_id
       and new.customer_id is not distinct from old.customer_id then
      new.status:=old.status;
    end if;
    new.details:=coalesce(new.details,'{}'::jsonb)||jsonb_build_object('serviceM8QuoteAudit',old.details->'serviceM8QuoteAudit');
  end if;
  return new;
end;
$$;
revoke all on function public.guard_servicem8_quote_audit() from public,anon,authenticated;
drop trigger if exists aac_guard_servicem8_quote_audit on public.jobs;
create trigger aac_guard_servicem8_quote_audit before update on public.jobs
for each row execute function public.guard_servicem8_quote_audit();
