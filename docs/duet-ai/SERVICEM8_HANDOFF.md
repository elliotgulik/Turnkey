# Duet quotes → ServiceM8 through TurnKey's handoff

Duet does not export to ServiceM8 itself. Once it has saved a quote the normal
TurnKey way (customer, job, quote, `quote_versions` snapshot by trigger), it
asks the **same business-scoped handoff service** the staff "Send quote to
ServiceM8" button uses, then tracks that transfer until the worker has
finished every step.

## What runs where

| Step | Code | Notes |
| --- | --- | --- |
| Save quote | `backend/src/ai/quoteRecord.js` `createQuote` | Writes `quotes` + `jobs` (details: services with `priceSnapshot`, `total`, `gstRegistered`, notes). The `sales_job_audit` trigger captures the immutable `quote_versions` snapshot (amount, details, customer row, business row). |
| Queue transfer | `backend/src/salesPlatform.js` `queueHandoff(businessId, {jobId, mode})` | Extracted from `POST /api/sales/servicem8/handoff`; the route now calls it. Same checks: job/quote state per mode, connection health, latest version matches current details and amount, `approvedLines` validity, customer has a name. Dedupe key `[job, generation, mode, version fingerprint, contact fingerprint]`; a re-queue of the same revision re-arms a failed task instead of duplicating it. |
| Transfer | `salesPlatform.js` `transfer(task)` (worker) | Unchanged pipeline: company (reused via `external_object_mappings`, full address, billing address), `syncHandoffContacts` (company BILLING primary, job JOB + BILLING with first/last/email/phone/mobile), `approvedLines` → `jobmaterial` rows with the matching `tax_rate_uuid`, `quotePdf` → `uploadQuoteAttachment`, lead badges. Status `Quote` for mode `quote`, promoted to `Work Order` for mode `approved`. |
| Track | `salesPlatform.js` `handoffStatus(businessId, key)` | Extracted from `GET /api/sales/servicem8/handoff-status`. `state === 'succeeded'` is the only completion signal. |
| Duet bridge | `backend/src/ai/handoffSync.js` | `queue` / `status` wrappers that never throw; `contactReviewReason` flags wording like "property manager" or "invoice the owner". |
| Journey | `backend/src/ai/journey.js` | `queueHandoff(j, mode)` after `createQuote` (mode `quote`) and after a recorded acceptance (mode `approved`); `trackHandoffs(j)` on every worker tick; `recordAcceptance` for email acceptances. |

## Journey behaviour

- **Quote saved** (`stepQuote` / approved `send_quote`): queue mode `quote`
  before the customer email goes out. The email never mentions ServiceM8.
  `data.handoff.quote = {key, state, queuedAt, url}`; activity
  `servicem8_handoff_queued`.
- **Polling**: while a transfer is queued/running/failed and less than an hour
  old, the journey's `next_action_at` is clamped to two minutes (in `save`).
  Each tick calls `handoffStatus`. Completion logs
  `servicem8_handoff_complete` with the ServiceM8 job URL; failure logs
  `servicem8_handoff_failed` once per distinct message (the handoff worker
  keeps its own retries). A 409 at queue time (for example the version row not
  written yet) is retried on later ticks up to 6 times; "not connected" is
  recorded once as `skipped` and not retried.
- **Acceptance**: the public quote page already runs
  `respond_to_public_quote` (quote accepted, job won, accepted version frozen
  by the quotes trigger), so `onQuoteAccepted` only queues mode `approved`. An
  acceptance by email first goes through `records.recordAcceptance`, which
  mirrors that RPC (quote → accepted unless expired, job → won unless already
  further along, `activity_log` entry); only a recorded acceptance queues the
  approved transfer. If it cannot be recorded (expired quote) the journey
  escalates rather than transferring a work order.
- **Nothing is marked won by Duet except through that acceptance path.**
  Mode `quote` leaves `quotes.status = 'sent'`.
- **Different bill payer / site contact**: TurnKey's data model holds one
  customer contact per job (`customers` has no billing contact; the handoff
  creates company BILLING and job JOB/BILLING contacts from that one record).
  Duet therefore does not claim separate-contact support. When the enquiry
  text mentions a property manager, landlord, tenant, "on behalf of",
  "invoice the owner" and similar, the journey records
  `data.handoff.contactReview` and logs `servicem8_contact_review` so a
  person adds the right contact in ServiceM8 before invoicing. The enquirer
  is never silently substituted as a known different bill payer.

## Pricing guarantees (inherited from the handoff)

- Lines come from the saved snapshot's `services[].priceSnapshot`, in order,
  quantity `1` each, allocated against the saved `amount` to the cent (Duet's
  per-line prices already include the package discount and sum to the total).
- `displayed_amount_is_tax_inclusive` follows the saved `gstRegistered`;
  `price` is ex-GST once; `tax_rate_uuid` is the active 15% (or 0%) rate.
- Internal cost, margin and measurement notes (`estimatedCost`,
  `estimatedMarginPct`, `salesNotes`) never reach ServiceM8: the job
  description is service names plus `jobNotes`; the PDF is customer facing.
- A correction to the customer's email or phone produces a new transfer key
  and updates the same three contacts in place; the quote content, PDF and
  lines are untouched.

## Verification (automated)

- `backend/src/salesPlatform.test.js` "Duet:" tests drive `queueHandoff` →
  worker `transfer` → `handoffStatus` on a Duet-shaped snapshot and read back
  the remote records: company name and addresses, Quote status and company
  link, three contacts with names/email/phone/mobile, three billing lines
  summing to `799.00` with the right tax rate, PDF content, idempotent
  retry (no second company/job/contact/line/attachment), an existing company
  keeping a distinct billing address, corrected contacts updating in place,
  and the quote → approved promotion of the same job to Work Order.
- `backend/src/ai/journey.test.js` covers queue-after-save, polling to
  completion, failure reporting, not-connected skip, 409 retry, public-page
  and email acceptance paths, expired acceptance escalation, and the contact
  review flag.
- `backend/src/ai/handoffSync.test.js` covers the bridge's error mapping.

Not verified here: a live transfer against the Nova ServiceM8 account (needs
the branch deployed with the Supabase migrations applied and ServiceM8
connected in Connections). The ServiceM8 connector in this chat cannot run the
backend worker, so job 681 created earlier still has no billing lines; the
first Duet lead through the deployed branch will create a fully populated
Quote instead.

## Existing ServiceM8 clients

ServiceM8 returns 400 on `POST /company.json` when an active client with the
same name already exists (seen live on 13 Dec 2026: a client created through
the chat connector blocked the transfer). The worker now looks up active
clients by exact name before creating one and adopts a single match into the
`company` mapping (preferring the one whose address matches the property when
there are several); if the create still returns 400 it looks up again and
adopts. Two or more same-name clients with no address match fail the task with
a clear 409 message asking for a merge in ServiceM8. The contact sync then
updates the adopted client's name and address and keeps a billing address that
already differs.

## Remaining gaps

- Separate bill payer / property manager contacts need a data-model change
  (a second contact on the job or customer) before Duet can create them.
- Failed transfers surface in the Duet activity log, not as a push
  notification.
- Duet polls for an hour at two-minute intervals, then on the journey's own
  cadence; a transfer that completes later is still recorded the next time the
  journey is ticked.
- Email acceptance uses the quote's 30-day validity, like the public page.
