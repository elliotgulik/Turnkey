# The Radar prompt box, objection replies and time on jobs (16 Dec 2026)

Three additions to Radar AI, all without paid AI. Customer messages are drafted
from fixed templates in Nova's voice and go out only when a person approves them.

## Prompt box (`backend/src/ai/commands.js`, `ai-dashboard.js`)

A text box at the top of the Radar AI view. The request is read with fixed rules
(`parseCommand`): day words resolve to Auckland dates (`resolveDay`: today,
tomorrow, Thursday, next Thursday, the 18th, 18/12, 2026-12-18), and the verbs and
nouns pick an intent. There is no model, so a request it does not understand gets
the help list instead of a guess.

| Request | Intent | What it reads | What it proposes |
| --- | --- | --- | --- |
| "see if the Thursday bookings can move to Friday" | `move_booking` | ServiceM8 schedule mirror (`calendar_events`), crew profiles and days off, bookings on the target day, forecast at the business base | One "could we come on Friday instead?" email per booking that fits; a "Move it in ServiceM8 now" button per draft |
| "what's on Monday" | `schedule_day` | the mirror | nothing |
| "weather this week", "which bookings are at risk from rain next week" | `weather` | Open-Meteo forecast, bookings per day | nothing (verdicts: good / marginal / not suitable, same thresholds as the Post Office weather panel) |
| "reschedule the rained-out jobs" | `weather_reschedule` | as above, plus the next good day each crew is free | a weather move email per at-risk booking |
| "follow ups", "chase the quotes" | `followups` | ServiceM8 jobs with status Quote | a personal follow-up only for quotes 14–30 days old (ServiceM8's own four emails run for the first 14 days; at 30 it marks them Unsuccessful) |
| "review requests" | `reviews` | ServiceM8 jobs Completed in the last 3 weeks, paid | a review ask with the saved Google review link, once per job |
| "payment reminders", "who owes us money" | `payments` | ServiceM8 jobs Completed with invoice_sent and no payment | a gentle reminder for invoices past the 7-day terms, once per day per job |

Routes (owner/manager): `POST /api/ai/command {text}` answers with
`{intent, summary, findings[], warnings[], proposals[], help}`;
`POST /api/ai/command/propose {proposals}` parks the chosen drafts as
`ai_approval_items` (kind `email_draft`, idempotency key `cmd:…`), which the
Approvals tab sends through the connected Gmail on approval exactly like any
other draft; `POST /api/ai/command/move {activityUuid,startUtc,endUtc}` updates
one ServiceM8 job activity (a staff action on the schedule, never a customer
message); `GET /api/ai/command/help`.

Limits, stated in the UI where they bite: SMS is not available from the backend,
so a booking with no email on file gets a warning to text from the ServiceM8 job;
paid status comes from ServiceM8 and Xero has been behind, so the payments answer
says to check Xero; the forecast is read at the business base, not per job.

## Objection replies (`backend/src/ai/objections.js`)

The Shark Pressure Washing scripts Elliot supplied, rewritten in Nova's voice:
personal, plain, no pressure, no fabricated figures (the only dollar figure is the
$1M public liability cover). `detectObjection` matches a quoted customer's reply
against eleven phrasings (getting other quotes, too expensive, the service feels
like a lot, another quote was cheaper, do it for less, talk to my partner, do you
have a card, already got a guy, happy with him, not happy with him, I'll get back
to you). In `deterministicTriage`, a match inside a `quote_sent` journey becomes
category `objection`; `journey.handleObjection` drafts the reply as an
`email_draft` approval (Draft mode) or escalates "not happy with their current
cleaner" as a **hot lead to call**, with no email. The complaint and discount
keyword flags are dropped for a matched objection (before any work is done,
"not happy with our guy" is pushback, not a complaint); refund, damage and
commercial still go to a person.

The same replies load into ServiceM8 as email templates (`POST
/api/ai/objections/servicem8`, button in System health), named "Nova reply: …",
using ServiceM8's `{job.contact_first}` merge field and a fixed "Elliot" sign-off,
so they can be picked when replying from a job in ServiceM8 too. ServiceM8 has no
inbound classification, so there the pick is manual.

## Time on jobs (`backend/src/ai/jobTime.js`, migration `20261220090000_duet_job_time.sql`)

Facts, not estimates, from two ServiceM8 sources:

1. **Check-in / check-out events.** `salesPlatform.subscribe` now also registers
   the `job.checked_in` and `job.checked_out` event webhooks (best effort). The
   callback stores whatever the payload carries (job, staff, time, position) in
   `ai_job_time_events` with the raw body, because ServiceM8 does not document the
   shape. Re-run "Connect status updates" on the ServiceM8 settings page so the
   event subscriptions exist for Nova's account.
2. **Crew positions.** When an owner turns on "Save crew positions" in the Time on
   jobs tab (`ai_global_controls.track_crew_location`), the journey worker polls
   `GET /staff.json` every five minutes and keeps each member's last-known
   `lat/lng/geo_timestamp` (one row per timestamp). Time within 150 m of the job
   address on the booked day counts as on site. ServiceM8 exposes only the current
   point per staff member, not a trail, so the poll is the trail.

`GET /api/ai/job-time` pairs check-ins per person per job, falls back to positions,
and reports elapsed (first arrival to last departure), labour (sum per person),
crew size and the variance against the booked time. Jobs with measured time are
what the duration model needs; once there are 12 or more, Learning can train on
them.

## Replies to ServiceM8 quotes (`backend/src/ai/quoteReplies.js`, migration `20261221090000_duet_quote_replies.sql`)

Every inbound email on a ServiceM8 job that is still at Quote status gets an answer.
The journey worker's two-minute tick reads `GET /email.json` (direction inbound,
related_object job, last 3 days), skips what `ai_quote_replies` already records,
reads the job, and classifies the reply with fixed rules (`classifyQuoteReply`):

| Reply | What happens |
| --- | --- |
| Decline ("gone with another company", "not interested", "decided not to") | `POST /job/{uuid}.json {status:'Unsuccessful'}`, a note on the job, and a short thank-you reply |
| Accept ("yes please, go ahead", "book us in") | a short "great, we'll come back with days" reply, a note on the job, a high-priority approval titled "Quote accepted: … book it" (the Work Order change stays with staff) |
| Objection (objections.js phrasings) | Nova's reply for that objection; "not happy with their current cleaner" is a call prompt, no email |
| Question / anything else | no email; the customer's words go to Approvals as a "Customer question to answer" item, answered from the ServiceM8 job |
| Auto-reply / out of office | ignored |

A decline wins over an objection in the same email; quoted text is stripped first.
Replies go through the email assistant gate (`deps.gate`, step `answer_question`):
in Draft mode (Nova's setting) they park as `email_draft` approvals and the
Approvals tab sends them from the connected Gmail on approval; only autonomous mode
with live actions sends them unseen, and then a note goes on the job. The status
change to Unsuccessful is not a customer message, so it happens on the decline itself.
`POST /api/ai/quote-replies/scan {dryRun:true}` shows how recent replies would be read.

Questions and unclear replies park as `customer_reply` items ("Customer reply to answer") with the
customer's words and the ServiceM8 job number; answer from the job, then press "Done, I've replied".
Needs migration `20261222090000_duet_customer_reply_kind.sql` (adds the kind to the check constraint).

### Answers from the quote (`backend/src/ai/quoteAnswers.js`)

With paid composing on (`DUET_AI_PROVIDER=anthropic`, `DUET_AI_COMPOSE=llm`, `ANTHROPIC_API_KEY`
on the backend), a question on a quote is answered by Claude from facts gathered off the record:
the job's quoted lines and total (ServiceM8 `/jobmaterial.json`), prices for services not yet on
the quote where Duet has measured the property (effort rates × stored quantities), and the fixed
terms. `verifyDraftFacts` rejects any dollar figure or time the facts do not contain; a question the
facts cannot answer (availability, discounts, unlisted prices) parks as "Customer reply to answer".
Drafts park in Approvals in Draft mode like every other email. Spend is capped by
`DUET_AI_MAX_CALLS_PER_DAY` and the NZ$ monthly limit in Radar's controls.

## Claude on customer replies, objections and the prompt box (16 Dec 2026, paid AI on)

- **Knowledge** (`backend/src/ai/novaKnowledge.js`): the Service & Process Guide, the Terms &
  Conditions and the scope rule "a house wash is the house, including the outside of the guttering;
  clearing inside the gutters is gutter cleaning" are in every customer-facing prompt and in the facts
  for quote answers. Prices never live there.
- **Quote answers** also estimate add-on prices for an unmeasured property by working the perimeter
  back from the house-wash line (`estimateFromQuote`, single storey unless the job says otherwise).
  Such drafts are titled "(price estimated from the quote: check it)".
- **Objections**: `personalObjectionReply` has Claude rewrite Nova's fixed reply for the customer's
  own message and register (same points, no new facts); the template is used when Claude is off or
  the rewrite cannot be trusted. Applies to ServiceM8 quote replies and Gmail journeys; with Claude
  triage on, pushback is still detected by the fixed rules.
- **Prompt box**: when the rules cannot read a request, Claude maps it to the same intents
  (`readCommand`); an instruction in the request ("apologise for the rain") makes Claude reword each
  message around it (`adapt`), shown as reworded. Commands never send anything themselves.
- **Owner corrections** (`backend/src/ai/corrections.js`): approving a draft after editing it asks
  "what did you change and why"; the note and the before/after excerpt become `owner_corrections` in
  later prompts, so a correction is made once.

## Sending through ServiceM8 (16 Dec 2026)

Elliot: approved drafts and quotes must go out through ServiceM8.

- `backend/src/ai/sm8Messaging.js` sends customer email with ServiceM8's Messaging API
  (`POST /platform_service_email`, linked to the job with `regardingJobUUID`), so it is on the
  job diary and replies land in the ServiceM8 inbox. ServiceM8 only allows this for an **OAuth**
  connection holding `publish_email`; an API-key connection cannot send.
- Quotes: there is no Send Quote endpoint. `sendQuote` generates ServiceM8's own Quote PDF
  (`POST /platform_produce_document`), saves it to the job, attaches the Service and Process
  Guide and T&Cs (found in ServiceM8 by file name, or `pricing_config.quoteEmail.attachmentUuids`)
  and sets `quote_sent`. Subject and body: `pricing_config.quoteEmail.{subject,bodyText}`.
  ServiceM8's online "review and sign" link is not part of an API-sent email.
- Every Duet send (journeys, quote replies, approved drafts via `POST /api/ai/approvals/:id/send`)
  goes through `createEmailRouter`: ServiceM8 when it may send, else Gmail plus a copy of the
  email as a note on the ServiceM8 job. `GET /api/ai/servicem8/messaging` says which.
- To switch ServiceM8 sending on: reconnect ServiceM8 with OAuth in Connections (the OAuth
  request now includes `publish_email publish_sms`; needs `SERVICEM8_CLIENT_ID/SECRET` on Render).

## Quote changes and availability in replies (16 Dec 2026)

Elliot: Radar should handle "reissue the quote with the spider treatment" and "what availability do
you have before Christmas?" itself, showing him everything before it is sent.

- Claude reads each quote reply (`readQuoteChange`): services to add (only ones we priced), a reissue,
  availability and a before-date.
- `quoteChanges.js` plans the change at Nova's package offer (existing lines grossed up from the old
  discount and re-discounted; add-ons at the new discount) and finds free days with the same slot
  finder bookings use (ServiceM8 calendar, crew, forecast). Days are offered, never held.
- The draft parks as an approval showing the exact ServiceM8 change, the new total, the offered days
  and the email. A reply that changes a quote always waits for approval, whatever the mode.
- On approval: lines re-priced and added on the ServiceM8 job (once, even on retry) with a diary
  note, ServiceM8's quote PDF generated and saved to the job, then the email sent with the PDF.

## Until the ServiceM8 OAuth add-on is approved

ServiceM8 forwards a customer's reply to the Nova inbox from messaging-service@post.servicem8.com.
Radar replies to that forwarded email from Gmail, threaded, and ServiceM8's Two Way Email adds the
reply to the job diary and sends it to the customer. Unverified: whether ServiceM8 passes an
attachment (the quote PDF) through; the email always states the new total in words.
