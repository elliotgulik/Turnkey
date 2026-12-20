-- Radar chat: conversations with Radar that continue across devices, and the backend
-- tasks that carry out what was asked (so work finishes with the phone locked or the
-- Mac off). Written only by the backend (service role); owners and managers read their
-- own business's rows.
begin;

create table if not exists public.ai_chat_conversations (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  user_id uuid,
  title text not null default 'New conversation',
  context jsonb,                         -- the record Radar was opened from: {kind, id, label}
  transcript jsonb not null default '[]'::jsonb, -- the model conversation, append-only
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ai_chat_conversations_recent on public.ai_chat_conversations (business_id, updated_at desc);

create table if not exists public.ai_chat_messages (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  conversation_id uuid not null references public.ai_chat_conversations(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  text text not null default '',
  context jsonb,                         -- record selected when this was sent
  attachments jsonb not null default '[]'::jsonb, -- [{path, filename, mimeType}] in turnkey-uploads
  receipts jsonb not null default '[]'::jsonb,    -- actions taken: [{kind, label, url, status}]
  client_id text,                        -- the device's id for the message: a repeated tap is one message
  created_at timestamptz not null default now(),
  unique (conversation_id, client_id)
);
create index if not exists ai_chat_messages_conv on public.ai_chat_messages (conversation_id, created_at);

create table if not exists public.ai_chat_tasks (
  id uuid primary key default gen_random_uuid(),
  business_id text not null references public.businesses(id) on delete cascade,
  conversation_id uuid not null references public.ai_chat_conversations(id) on delete cascade,
  message_id uuid not null references public.ai_chat_messages(id) on delete cascade,
  user_id uuid,
  status text not null default 'queued' check (status in ('queued','working','needs_input','completed','failed')),
  step text,                             -- what it is doing now, in plain words
  attempts int not null default 0,
  lease_until timestamptz,
  lease_token uuid,
  receipts jsonb not null default '[]'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (message_id)
);
create index if not exists ai_chat_tasks_open on public.ai_chat_tasks (status, lease_until) where status in ('queued','working');

alter table public.ai_chat_conversations enable row level security;
alter table public.ai_chat_messages enable row level security;
alter table public.ai_chat_tasks enable row level security;

drop policy if exists ai_chat_conversations_service on public.ai_chat_conversations;
create policy ai_chat_conversations_service on public.ai_chat_conversations for all to service_role using (true) with check (true);
drop policy if exists ai_chat_messages_service on public.ai_chat_messages;
create policy ai_chat_messages_service on public.ai_chat_messages for all to service_role using (true) with check (true);
drop policy if exists ai_chat_tasks_service on public.ai_chat_tasks;
create policy ai_chat_tasks_service on public.ai_chat_tasks for all to service_role using (true) with check (true);
grant all on public.ai_chat_conversations, public.ai_chat_messages, public.ai_chat_tasks to service_role;
grant select on public.ai_chat_conversations, public.ai_chat_messages, public.ai_chat_tasks to authenticated;

drop policy if exists ai_tenant_read on public.ai_chat_conversations;
create policy ai_tenant_read on public.ai_chat_conversations for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));
drop policy if exists ai_tenant_read on public.ai_chat_messages;
create policy ai_tenant_read on public.ai_chat_messages for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));
drop policy if exists ai_tenant_read on public.ai_chat_tasks;
create policy ai_tenant_read on public.ai_chat_tasks for select to authenticated
  using (business_id = (select public.current_business_id()) and (select public.current_business_role()) in ('owner','manager'));

commit;
