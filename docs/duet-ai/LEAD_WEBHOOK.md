# Duet AI: instant lead intake

> Superseded in part by `BACKGROUND_WORKER.md` (18 Dec 2026 migration): the
> trigger now writes an `ai_lead_events` outbox row on `public.leads` as well as
> `public.jobs`, and the webhook only wakes the worker. The setup below still
> applies; the same `ai_lead_webhooks` row supplies the wake secret.

New leads from the booking page, Wix and Meta all end up as a `jobs` row with
`status = 'new'`. Until now Duet only saw them when a person opened the lead,
or the two-minute email worker happened to look. This change makes the
database tell the backend the moment the row lands.

## How it works

1. **Trigger** (`supabase/migrations/20261216090000_duet_lead_webhook.sql`).
   `duet_lead_inserted` fires after insert on `public.jobs` when the status is
   `new`, looks up the business in `ai_lead_webhooks`, and uses `pg_net` to
   POST `{type, business_id, job_id, status, created_at}` to the backend with
   the business's secret in `X-Duet-Webhook-Secret`. No names, addresses or
   emails leave Postgres. A failure is logged as a warning and never blocks the
   insert.
2. **Route** (`POST /api/ai/leads/webhook`, `backend/src/aiJourneyRoutes.js`).
   Checks the secret in constant time, honours the emergency stop and the
   `quote_generation` automation switch, reads the job and its customer row
   with the service key, and answers `202` at once so the trigger's five-second
   budget is never hit. The journey then runs in the background.
3. **Lead shape** (`backend/src/ai/leadIntake.js`). Maps the booking tool's
   `requestedServices` (`service_id` first, then the service taxonomy rules on
   the name) to canonical services, drops anything it cannot place, and takes
   contact facts from the customer row before the job snapshot.
4. **Journey** (`createJourneyEngine().onInboundLead`). Opens a `web_lead`
   journey with the facts already filled, no triage call, then runs the normal
   identify -> assess (LINZ measurement) -> quote -> gate path. The quote is
   written onto the lead's own job (`existingJobId`), so the Leads view shows
   one record moving from new to quoted. Redelivery of the same job id is a
   no-op. A lead with no email is escalated to the approval inbox rather than
   quoted blind; a lead with no services gets the usual "which services?"
   question.

The ServiceM8 job with billing lines is created by the existing handoff when
the quote is accepted (or by the auto-handoff trigger when that is on), the
same as for email enquiries.

## Setup

1. Deploy this branch and apply the migration.
2. In the Supabase SQL editor (service role), register the backend once per
   business. Generate the secret locally, for example `openssl rand -hex 32`:

   ```sql
   insert into public.ai_lead_webhooks (business_id, url, secret)
   values ('<business id>', 'https://<backend host>/api/ai/leads/webhook', '<secret>')
   on conflict (business_id) do update set url = excluded.url, secret = excluded.secret, enabled = true;
   ```

3. Turn on the `quote_generation` automation in Duet settings (draft or
   assisted mode first). With it off, the webhook answers
   `{"accepted": false, "reason": "quote_generation_disabled"}` and nothing
   happens.
4. Submit a test lead from the booking page and watch the journey appear under
   Duet journeys within a second or two. `select last_sent_at from
   ai_lead_webhooks` confirms the trigger fired; `select * from net._http_response
   order by created desc limit 5` shows the backend's reply.

## Not covered yet

- Leads edited after insert (an address added later) do not re-fire; the
  journey's own "ask the customer" path covers missing facts.
- The secret lives in `ai_lead_webhooks` with RLS and no policies; only the
  service role and SQL editor can read it. Moving it to Supabase Vault is a
  follow-up.
- Nothing is applied to the live project by this change. The live app still
  runs `main`.
