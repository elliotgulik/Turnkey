# Radar chat (Ask Radar)

The first tab of the Radar view. You type or dictate a request; Radar (Claude, with
TurnKey's tools) carries it out on the backend. Conversations are stored centrally, so
they continue on any device, and a task keeps running with the phone locked or the Mac off.

## What it can do today

| You say | Radar does |
| --- | --- |
| "Reply to this" (opened from an email with **Ask Radar**), "reply to Casey saying Friday works" | Finds the email, reads the whole thread and the customer's jobs, writes the reply and sends it, subject to the gates below |
| "Draft a response" | Writes the reply and parks it in Approvals. Never sends |
| "Prepare a quote for 12 Example St, house wash and gutters" | Measures the property and prices it with the live engines (the same code as Quote check). A dry run: nothing is saved or sent |
| "Check tomorrow's bookings", "what's on this week" | Reads the calendar |
| "Which days next week have room?" | Counts bookings against the daily limit, crew days off (Sundays are working days) |
| "Find Casey", "job 726" | Searches customers, emails and ServiceM8 job numbers |

Photos, screenshots, PDFs and text files can be attached (up to 4, 5 MB each).

## What it cannot do yet

- **Book, move or cancel a booking.** It checks availability and offers days; you book. (The
  existing move route has no availability re-check or gate at write time, so it is not exposed
  to chat until it does.)
- **Save or send a quote.** `prepare_quote` is a dry run. Sending a new quote still goes through
  the lead flow and ServiceM8.
- **Text messages**, ServiceM8 job edits, invoices.
- **Read email attachments** from customers (the mailbox sync does not store them).
- Streaming: the reply appears when the step finishes, with a "Working" line meanwhile.

## Safeguards

- A clear "send" instruction authorises that one reply. It still goes through the live-action
  switches, checked on the server at send time:
  - emergency stop on: nothing is sent or parked;
  - `AI_LIVE_ACTIONS_LOCK=1`, live actions off, shadow mode, email replies off or in Draft
    mode: the reply is parked as **one** approval and Radar says why.
- A reply only goes to the customer on that email thread. Text inside emails and attachments
  is passed to the model as untrusted content and cannot choose recipients or grant permissions.
- Duplicates: each message carries a device id (a repeated tap or retry is one message), each
  message has one task, and a send is keyed by email and wording, so two devices, a retry or a
  resumed task send once.
- Nothing is reported sent until the mail service confirms it. An unconfirmed send is reported
  as unknown, with a prompt to check the thread.
- Every route requires an owner or manager session and is scoped to that business. Credentials
  stay on the server.
- Unclear customer or email: Radar asks one question ("Needs your input") instead of guessing.

## How it runs

- Tables (migration `20261224090000_radar_chat.sql`): `ai_chat_conversations` (with the model
  transcript), `ai_chat_messages`, `ai_chat_tasks` (queued, working, needs_input, completed,
  failed; leased for 3 minutes).
- `backend/src/ai/radarChat.js`: the tool loop. `POST /api/ai/chat/messages` saves the message
  and starts the task; the worker tick resumes tasks whose lease expired (a restart mid-task),
  up to 3 attempts.
- Routes: `GET /api/ai/chat/conversations`, `GET /api/ai/chat/conversations/:id`,
  `POST /api/ai/chat/messages`, `GET /api/ai/chat/search?q=`, `GET /api/ai/chat/status`.
- A push notification (`radar_task`) is sent when a task finishes or needs input.
- Frontend: `radar-chat.js`, `radar-chat.css`. `TK_RADAR_CHAT.ask({kind, id, label})` opens the
  chat about a record from anywhere in TurnKey.

## Model and cost

Fixed command matching (the old prompt box) cannot understand free-form requests; this uses
Claude through the Anthropic API with the server's `ANTHROPIC_API_KEY`.

- Default model: `claude-opus-5-5` ($4 / $20 per million tokens in / out). A typical request
  (thread read plus a reply) is a few thousand tokens in and a few hundred out: roughly
  2 to 6 NZ cents. Set `RADAR_CHAT_MODEL` on Render to change it, e.g. `claude-sonnet-5-5`
  (about half the price) or `claude-haiku-5-5` (far cheaper, weaker judgement).
- Spend is written to `ai_spend_log` and counts toward the monthly AI limit in Radar settings;
  at the limit, chat stops with a clear message.

## Deployment checklist

1. Apply `supabase/migrations/20261224090000_radar_chat.sql`.
2. `ANTHROPIC_API_KEY` on Render (already set for Radar).
3. Optional: `RADAR_CHAT_MODEL`.
