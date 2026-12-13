-- The push client and delivery worker both rely on this device opt-in flag.
-- Preserve subscriptions, tenant policies and all existing permissions.
alter table public.notification_subscriptions add column if not exists enabled boolean not null default true;
