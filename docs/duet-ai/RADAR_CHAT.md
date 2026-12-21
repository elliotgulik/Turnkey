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
| "Quote the new leads", "quote the Smith lead" | Lists the Leads inbox and has Radar measure and price each lead; the quote waits in Approvals |
| "Quote a house wash at 21 Example Tce for Pk, pk@example.com" | Starts a quote for someone not in the Leads inbox; it waits in Approvals |
| "What's waiting?", "send Reena's quote", "send it but make the house wash $450" | Lists Approvals; approving a quote creates the ServiceM8 job and sends the quote through ServiceM8, approving a draft sends the email. The same decision the Approvals screen makes |
| "What's happening with job 648?" | Reads the ServiceM8 job: status, contact, quote lines, bookings, recent emails and notes |
| "Email job 648 saying we can do Friday" | Emails the job's contact through ServiceM8 (shows in the job diary). Draft mode parks it in Approvals |
| "Text job 648 that we're running 10 minutes late" | Texts the mobile saved on the job through ServiceM8. See limits |
| "Send the quote on job 648" | ServiceM8's quote email (PDF, Service Guide, terms), then the Pending Quotes queue |
| "Mark 766 unsuccessful, he's doing it himself" | Changes a quote's status and leaves a note saying why |
| "Book job 683 for Friday 8 January at 9 with Luca" | Checks the daily limit and that the crew member is free, writes the visit to ServiceM8 and moves a quote to Work Order. Only when you say the customer agreed to that day |
| "Move Thursday's bookings to Friday", "weather this week", "payment reminders" | Runs the command box's schedule tools; messages it prepares wait in Approvals |

Photos, screenshots, PDFs and text files can be attached (up to 4, 5 MB each).

## What it cannot do yet

- **Texts are unproven.** ServiceM8 documents its text service for OAuth connections and Nova
  is connected with an API key. Radar tries the send and reports ServiceM8's answer; a refusal
  is shown as failed. Texts cannot wait in Approvals, so Draft mode blocks them.
- **Move or cancel one booking by name.** Use the schedule commands ("move Thursday's bookings
  to Friday"), which draft the customer message and leave the move as a button.
- **Quotes with no measurable service** (a "commercial patio", a lead that names no service):
  Radar says what is missing and does not invent a price.
- Invoices and payments.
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
