-- Completion and owner alerts are one transaction. Existing completed audits stay intact.
begin;
create or replace function turnkey_private.checklist_photos_required()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare kind_required text;
begin
 if new.completed_at is null then return new; end if;
 if tg_op='UPDATE' and old.completed_at is not null then return new; end if;
 foreach kind_required in array array['before_photo','after_photo'] loop
  if not exists(select 1 from public.attachments a join storage.objects o on o.name=a.path and o.bucket_id='turnkey-uploads'
    where a.business_id=new.business_id and a.job_id=new.job_id and a.kind=kind_required
      and a.path like new.business_id||'/job-photos/'||new.job_id::text||'/'||kind_required||'/%') then
   raise exception 'Add at least one % before completing the checklist.',replace(kind_required,'_',' ') using errcode='23514';
  end if;
 end loop;
 return new;
end $$;
drop trigger if exists checklist_photos_required on public.post_job_checklists;
create trigger checklist_photos_required before insert or update on public.post_job_checklists
for each row execute function turnkey_private.checklist_photos_required();

create or replace function turnkey_private.notify_checklist_owners()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare customer_name text;
begin
 if new.completed_at is null then return new; end if;
 if tg_op='UPDATE' and old.completed_at is not null then return new; end if;
 select c.name into customer_name from public.jobs j left join public.customers c on c.id=j.customer_id and c.business_id=j.business_id
 where j.id=new.job_id and j.business_id=new.business_id;
 insert into public.notifications(business_id,user_id,type,title,message,url,data)
 select new.business_id,u.id,'job_checklist_completed','Job checklist completed',
 new.employee_name||' completed the checklist for '||coalesce(nullif(customer_name,''),'a job')||'. Before and after photos are saved.',
 '/index.html?open=calendar',jsonb_build_object('jobId',new.job_id,'employeeId',new.employee_id,'completedAt',new.completed_at)
 from public.users u where u.business_id=new.business_id and u.role='owner';
 return new;
end $$;
drop trigger if exists notify_checklist_owners on public.post_job_checklists;
create trigger notify_checklist_owners after insert or update on public.post_job_checklists
for each row execute function turnkey_private.notify_checklist_owners();
revoke all on function turnkey_private.checklist_photos_required(),turnkey_private.notify_checklist_owners() from public,anon,authenticated;
grant execute on function turnkey_private.checklist_photos_required(),turnkey_private.notify_checklist_owners() to service_role;
commit;
