-- Approval items for a customer reply that a person must answer or act on
-- (a question Radar must not guess at, a hot lead to call). Used by
-- ai/quoteReplies.js and the journey's escalations.
alter table public.ai_approval_items drop constraint if exists ai_approval_items_kind_check;
alter table public.ai_approval_items add constraint ai_approval_items_kind_check check (kind in (
  'email_draft','booking_proposal','quote','measurement','pricing_anomaly','schedule_conflict','complaint','failed_automation','customer_reply'
));
