# Radar automations screen

The **Automations** tab in Radar lists every automation Nova runs, in three groups.

| Group | Where it runs | Switching and editing in Radar |
| --- | --- | --- |
| Radar | TurnKey's backend, day and night | Takes effect at once: on/off, mode, and the quote follow-up messages and timing |
| Claude scheduled tasks | Claude (cloud, or the Mac app for local tasks) | Saved as a request and shown as "Waiting for Claude" until a Claude session applies it |
| ServiceM8 | ServiceM8 itself | Listed for reference; changed in ServiceM8 |

## Why Claude tasks wait

Radar's server has no way to switch a Claude scheduled task: only a Claude session signed in
to the account can. So Radar stores what each task is now and, separately, the change an
owner asked for (`ai_external_automations.desired`). The screen never shows a task as
switched until Claude reports that it is.

## Syncing

A Claude session:

1. reads the requests (`GET /api/ai/automations/external/requests`, or the connector tool
   `turnkey_automation_requests`);
2. applies each one to the real task (on/off, instructions, schedule, name);
3. reports every task's current state (`POST /api/ai/automations/external/sync`, or
   `turnkey_sync_automations`), a few tasks per call. `complete: true` removes tasks that
   no longer exist. A sync without `prompt` keeps the stored instructions.

Ask Claude to "sync automations" to do this on demand. For it to happen unattended, connect
TurnKey to Claude (Settings, Claude access, with changes allowed) and give a scheduled task
those two tools.

Task names and instructions are stored and shown as text. They are never treated as
instructions by Radar.

## Needs

Migration `20261225090000_radar_external_automations.sql`. Until it is run, the Radar group
works and the Claude group says the database update is needed.
