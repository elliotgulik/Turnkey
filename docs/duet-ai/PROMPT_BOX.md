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
