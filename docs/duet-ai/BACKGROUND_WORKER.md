# Duet AI: the background worker

Duet runs inside the backend process on Render. A lead is picked up the moment
its row lands in Postgres, whether or not anyone has TurnKey open. Nothing in
this path depends on a browser tab, a Claude session, a frontend timer or an
in-memory queue.

## Architecture

```
booking page / Wix / Meta ──► public.leads ──┐
                                             ├─► trigger ──► ai_lead_events (outbox) ──► worker ──► journey
manual lead in the CRM ─────► public.jobs ───┘      │
                                                     └─► pg_net POST /api/ai/leads/webhook  (wake; best effort)
```

1. **Outbox** (`supabase/migrations/20261218090000_duet_durable_intake.sql`).
   `duet_lead_outbox` fires after insert on `public.leads`; the rewritten
   `duet_notify_new_lead` fires after insert on `public.jobs` with status
   `new`. Both write one `ai_lead_events` row (unique on business, source table
   and source id, so a redelivered insert cannot make a second event). The row
   carries `origin`: `live`, `import` (historical imports: `historicalImport`
   or `importedFrom`), `sync` (a jobs row that mirrors a leads row the worker
   already evented) and `backfill`. Only `live` events start customer contact;
   the rest are marked `skipped` with the reason.
2. **Wake** `duet_wake_backend` POSTs `{type: "lead_event.created", event_id}`
   through pg_net with the business's `ai_lead_webhooks` secret. The route
   verifies the secret and calls `worker.wake()`. If the POST never arrives the
   15 s recovery poll finds the row anyway. The old `{job_id}` body still works
   and is turned into an outbox row.
3. **Worker** (`backend/src/ai/duetWorker.js`, started from `installAiAutomation`
   when `STORAGE=supabase`). Each cycle calls `claim_ai_lead_events` (FOR UPDATE
   SKIP LOCKED, five-minute lease, live first), processes up to three events at
   once, then claims due journeys per business with `claim_due_journeys` and
   ticks each one. A boot sweep runs on start, so work abandoned by a crashed
   instance is reclaimed when its lease expires. Heartbeats go to
   `ai_worker_heartbeats` every 30 s.
4. **Conversion** (`backend/src/ai/leadConversion.js`). A `leads` row becomes a
   customer and a `jobs` row with the same `details` shape the CRM's own
   `ingestQuoteRequest` writes, so the Leads view shows one record either way.
   It claims the lead with `claimed_at` like a tab does, defers if a tab holds a
   fresh claim, dedupes on the intake identity (`externalSource` +
   `externalId`) and acks the lead so the tab never converts it again.
   `getPendingLeads` also hides leads the worker holds or finished.
5. **Journey** (`backend/src/ai/journey.js`) is the durable workflow. Its state
   is the stage: `new → identified → awaiting_info → assessing → quoting →
   quote_sent → accepted → slots_offered → booking → confirmed`, plus
   `escalated`, `failed`, `declined`, `closed`. Every step is checkpointed in
   `ai_journeys`; external writes are idempotent (handoff keys, email
   idempotency keys, booking reservations). `quote_sent` and `confirmed` are set
   only after the send or booking succeeded.

### Retries and failure handling

- Backoff with full jitter: 15 s, 30 s, 60 s … capped at one hour; ten attempts.
- A credential failure (401/403, `EMAIL_NOT_CONNECTED`, `invalid_grant`) stops
  retrying at once and notifies the owner to reconnect.
- Exhausted events stay in `ai_lead_events` as `failed` with `attempts = 10` and
  the last error; the Operations tab lists them with a Retry button
  (`POST /api/ai/worker/events/:id/retry`).
- A lead a CRM tab is converting at the same moment is retried 90 s later
  (`LEAD_CLAIMED_ELSEWHERE`), never converted twice.
- Structured JSON logs carry `event_id`, `workflow_id`, `business_id`, stage
  timings and `lead_saved_to_start_ms`.

### Operations

`GET /api/ai/worker/status` (owner/manager) returns workers seen in the last
hour, queue depth, oldest pending age, dead-letter count, measured latency
percentiles and alerts (`no_worker_heartbeat`, `queue_stalled`, `queue_growing`,
`repeated_failures`, `paused`). The Duet dashboard's **Operations** tab renders
it. The emergency stop (`ai_global_controls.emergency_stop`) and the
`quote_generation` automation switch pause everything per business; paused
events are marked `skipped` and can be retried.

## Measured performance

Local harness (`node harness.mjs N`, real engine and worker loop, in-memory DB,
providers stubbed to latencies seen earlier: geocode 180 ms, LINZ 420 ms,
outline 350 ms, aerial vision 2.6 s, quote save 120 ms, email send 900 ms):

| Leads at once | Worker concurrency | Lead saved → processing start p95 | Lead saved → quote ready p95 | All reached `quote_sent` |
|---|---|---|---|---|
| 1 | 3 | < 1 ms | 2.9 s | yes |
| 5 | 3 | 4.0 s | 6.9 s | yes |
| 20 | 3 | 24.0 s | 26.9 s | yes |

What this does and does not show:

- Worker overhead per lead is about 120 ms (conversion) plus the providers.
  The quote path is bounded by the assessment providers, mainly the vision
  read; a complete-data enquiry reaches a ready-to-send quote in about 3 s
  when the providers answer at the stubbed speeds.
- The 5 s processing-start target holds for one lead at a time and for bursts
  of three. A burst of twenty live leads queues behind the concurrency limit;
  raise `concurrency` in `createDuetWorker` or run a second instance if that
  burst pattern is real for the business.
- **No production measurement exists yet.** The Duet tables are not in the live
  database and the branch is not deployed, so nothing here has been observed
  with browsers closed on Render. The Operations tab reports the real numbers
  once the migrations are applied.
- Meta leads also wait on Meta's own sync before the row exists (observed up to
  26 min). That is upstream and not counted.

## Deployment settings

Render web service `turnkeynova` (root `backend`, `npm install`, `npm start`):

| Setting | Value | Why |
|---|---|---|
| Plan | A plan that does not sleep (Starter or above) | A free instance sleeps after idle; a sleeping process has no worker. The pg_net wake would cold-start it (~30 s), but the recovery poll and heartbeats only run while the process is up. |
| `STORAGE` | `supabase` | Starts the worker. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | existing | Outbox claims, conversions, journeys. |
| `ANTHROPIC_API_KEY` | existing | Elevation and aerial reads, email composition. |
| `LINZ_API_KEY`, `LINZ_BASEMAPS_KEY` | existing | Measurement. |
| `GOOGLE_MAPS_SERVER_KEY` | **new, optional** | Street View Static + metadata API for per-elevation storeys. Without it the storey assessor reports Street View as unavailable and asks the customer. Not the frontend `TURNKEY_MAPS_KEY`. |
| `AI_LIVE_ACTIONS_LOCK`, `AI_ALLOW_AUTONOMOUS_SEND` | existing | Live sends stay behind the existing locks and automation modes. |

Database, once per environment:

1. Apply migrations `20261213…` through `20261218090000_duet_durable_intake.sql`
   (none of the Duet tables exist in production today).
2. Register the backend for the business (see `LEAD_WEBHOOK.md`); the same
   `ai_lead_webhooks` row supplies the wake secret.
3. Turn on `quote_generation` (draft or assisted first).

External dependencies: Supabase Postgres with `pg_net`; Render; Anthropic API;
LINZ; Nominatim/OSM/ArcGIS outlines; ServiceM8 (through the existing handoff
lanes, no second transfer implementation); Gmail or ServiceM8 for sends;
optionally Google Street View.

## Browser steps replaced

| Was done in a browser | Now |
|---|---|
| Converting a `leads` row to a CRM lead (a signed-in tab polling `/api/leads/pending`) | `leadConversion.js` in the worker |
| Opening the lead so the jobs trigger or a person starts Duet | Outbox event on insert |
| Google Earth passes to judge storeys | Street View distinct-view reads when the key exists; otherwise the customer question. Oblique aerial imagery is still read where LINZ imagery exists. |
| Re-running the daily sweep from a tab | Boot sweep, 15 s recovery poll, `POST /api/ai/worker/sweep` |

Everything else (quote save, ServiceM8 transfer, sends, booking) was already a
backend call and is unchanged.

## Tests

`npm --prefix backend test` (744 passing) covers: lead arrival without a
browser, duplicate events, imports and sync mirrors that must not trigger
outreach, worker death mid-task and lease reclaim, provider outage with
backoff, credential failure fast-fail with notification, due-journey leasing,
wake, heartbeat, server-side conversion shape and dedupe against a tab, the
street-number address rule, the storey question and the no-single-storey
default. Not covered by automated tests: real pg_net delivery and
`claim_ai_lead_events` under concurrent Postgres sessions (the SQL uses the same
`FOR UPDATE SKIP LOCKED` pattern as `claim_integration_task`).
