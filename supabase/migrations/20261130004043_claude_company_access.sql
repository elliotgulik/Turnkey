-- Revocable company credentials for Claude. Raw keys never enter the database.
create table if not exists public.claude_connections (
 id uuid primary key default gen_random_uuid(),
 business_id text not null references public.businesses(id),
 created_by uuid not null references public.users(id),
 token_hash text not null unique check(token_hash ~ '^[a-f0-9]{64}$'),
 allow_writes boolean not null default false,
 created_at timestamptz not null default now(),
 last_used_at timestamptz,
 revoked_at timestamptz,
 unique(business_id,id)
);
create unique index if not exists claude_one_active_connection on public.claude_connections(business_id) where revoked_at is null;
create table if not exists public.claude_access_log (
 id uuid primary key default gen_random_uuid(),
 business_id text not null,
 connection_id uuid not null,
 actor_id uuid not null references public.users(id),
 tool text not null,
 resource text,
 record_id text,
 mutation boolean not null default false,
 request_hash text,
 state text not null default 'pending' check(state in ('pending','succeeded','failed','unknown')),
 result jsonb,
 created_at timestamptz not null default now(),
 finished_at timestamptz,
 foreign key(business_id,connection_id) references public.claude_connections(business_id,id)
);
create index if not exists claude_audit_company_date on public.claude_access_log(business_id,created_at desc);
alter table public.claude_connections enable row level security;
alter table public.claude_access_log enable row level security;
revoke all on public.claude_connections,public.claude_access_log from public,anon,authenticated;
grant all on public.claude_connections,public.claude_access_log to service_role;

create or replace function public.issue_claude_connection(p_business text,p_actor uuid,p_hash text,p_write boolean)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare c public.claude_connections;
begin
 perform 1 from public.users where id=p_actor and business_id=p_business and role='owner' for share;
 if not found then raise exception 'Owner access required' using errcode='42501';end if;
 perform 1 from public.businesses where id=p_business for update;
 if not found or p_hash is null or p_hash !~ '^[a-f0-9]{64}$' then raise exception 'Invalid connection' using errcode='22023';end if;
 update public.claude_connections set revoked_at=now() where business_id=p_business and revoked_at is null;
 insert into public.claude_connections(business_id,created_by,token_hash,allow_writes)
 values(p_business,p_actor,p_hash,coalesce(p_write,false)) returning * into c;
 insert into public.claude_access_log(business_id,connection_id,actor_id,tool,state,finished_at)
 values(p_business,c.id,p_actor,'connection_created','succeeded',now());
 return jsonb_build_object('id',c.id,'created_at',c.created_at,'allow_writes',c.allow_writes);
end $$;
revoke all on function public.issue_claude_connection(text,uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.issue_claude_connection(text,uuid,text,boolean) to service_role;
