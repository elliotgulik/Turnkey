# Duet quote-and-transfer workflow

One backend call takes a lead/job id through find lead → geocode/measure →
storeys → price/save → transfer/verify, with checkpoints, a property
assessment cache and a status Claude polls instead of driving screens.

## 1. Instrumentation of the manual workflow (measured)

Source: the timestamps of every tool call in the session that quoted Oliver
Tyack, 1 Kearns Drive, on 13 Dec 2026 (manual flow: TurnKey workspace in the
browser pane, Google Earth, Overpass/ArcGIS scripts, ServiceM8 handoff).
Total wall time **675 s** from "do the new lead" to the verified ServiceM8 job.

| Stage | Wall time | What the time went on |
|---|---:|---|
| Find lead | 27 s | `loadFromSupabase()` in the workspace, two ServiceM8 duplicate searches |
| Geocode + measure | 387 s | Nominatim 1 s; Overpass 502s and retries (3 attempts, ~55 s); LINZ-mirror query written ad hoc (~30 s); Google Earth: 4 navigations, viewport resize, zoom, 7-point ruler trace (~105 s); the rest is reasoning and tool round trips |
| Storeys | 34 s | one more Google Earth oblique navigation and zoom (two earlier obliques were taken during measurement) |
| Price + save | 159 s | workspace tab load 45 s; four JavaScript probes to find the record and its line shape (~80 s); one write 15 s |
| Transfer + verify | 45 s | queue 1 s; handoff worker 25 s; ServiceM8 read-back 3 s; stage update |
| Tool round trips | — | 50 tool calls at roughly 5–10 s of model and transport overhead each, spread across the stages above |

External requests in the manual run: 3 Nominatim/Overpass/ArcGIS attempts that
failed or were retried, 5 Google Earth page loads, 4 ServiceM8 connector calls,
about 9 workspace JavaScript executions each doing their own Supabase reads.

### The three largest sources of delay

1. **Measurement without a footprint source (≈58 %).** OSM and LINZ have no
   outline for new subdivisions; each fallback was discovered and scripted by
   hand, then the roof was traced in Google Earth, which needs the desktop
   layout and several navigations.
2. **Operating the workspace UI to save the quote (≈24 %).** Finding the
   record, learning the line shape and writing it through the browser took
   four probes; the backend already had `quoteRecord.createQuote` for this.
3. **Serial tool round trips.** Every lookup, screenshot and poll was its own
   turn. The transfer itself (25 s in the worker) was a small share.

## 2. What changed

### One orchestration call
`backend/src/ai/quoteWorkflow.js` — `createQuoteWorkflow(deps).start({ businessId, jobId, inputs })`
returns at once with a run id; the stages continue in the background and
`status()` reports them. Routes (owner/manager, business-scoped):

```
POST /api/ai/quote-workflow            { jobId, inputs?, fresh? }   → 202 { runId, status, stage, ... }
GET  /api/ai/quote-workflow/:runId                                 → { status, stage, completed, needs, result, timings, quote, assessment, transfer }
POST /api/ai/quote-workflow/:runId/resume { inputs }               → 202 (continue a needs_input or failed run)
```

`result` keeps four facts apart and never reports queued work as done:
`quoteSaved`, `transferQueued`, `transferVerified`, `customerMessageSent`
(always false: this workflow does not send to the customer).

Claude's job is now: start the run, poll `GET` every few seconds, and when
`status` is `needs_input`, do the one assessment pass it asks for (see §4),
then `resume` with the answer.

### Stages and checkpoints (`ai_quote_runs`)

| Stage | What runs | Checkpoint |
|---|---|---|
| load | job + customer (one select), business settings — together; then customer history and the saved-assessment lookup — together | lead facts, requested services, property key, map pin |
| assess | reuse a suitable cached assessment, else `propertyAssessment.run` with concurrent providers | attributes, quantities, evidence, provider list |
| price | `deps.quote.build` → `recommend` → cost-engine.js + pricing-engine.js from the business's **current** `pricing_config` | lines, total, fingerprint, pricedAt |
| save | `quoteRecord.createQuote({ existingJobId })`: the lead's own job becomes the quote, the DB trigger freezes the immutable `quote_versions` row | jobId, quoteId, publicUrl |
| transfer | `handoffSync.queue` → `salesPlatform.queueHandoff` (the same queue, contact sync, billing-line and PDF lanes the staff button uses; nothing new was added there) | handoff key |
| verify | poll `handoffStatus`; on success read the ServiceM8 job and its billing lines back through `salesPlatform.readList`: status Quote, total to the cent, line count | state, url, checks |

A retry (`POST` again for the same job, or `resume`) loads the same run row
and skips every checkpointed stage, so a failure in `save` never measures
again and a failure in `transfer` never creates a second quote. A job that
already carries a Duet quote is reused rather than re-quoted (pass
`inputs.requote` to override). A partial unique index allows one live run per
job.

### Property assessment cache (`ai_property_assessments`)
`backend/src/ai/propertyCache.js`. Key: `linz:<address_id>` when LINZ knows the
address, else the normalised address (unit, number, road, suburb). Each row
stores the measurement source, imagery/capture date, evidence hash (outline
geometry + answers), confidence, verification date and the services it
covers. Reuse requires: not superseded, covers every requested service with a
non-unknown quantity, storeys known for wall-height services, younger than a
year (three years once verified), and an unchanged evidence hash when fresh
evidence is in hand. A new assessment supersedes the old one; `supersede()`
invalidates on property, scope or evidence change. Prices are stripped before
saving, and the price stage always runs from current settings.

### Concurrent property data
`propertyAssessment.run` now runs, with a bounded limiter (4) and per-host rate
limits (Nominatim 1/s, Overpass 1 at a time, ArcGIS 4/s, LINZ 8/s):

- identification: LINZ addresses when configured, else the lead's own map pin (no request), else Nominatim;
- outlines: LINZ parcel → outlines chain **concurrently** with the keyless LINZ mirror on ArcGIS and OSM Overpass; ranked LINZ > mirror > OSM, nearest building within 45 m; OSM `building:levels` is kept as a labelled storey source when it traced the same building;
- height: LiDAR sampling (14 raster reads, now 4 in flight) **concurrently** with the aerial tile + vision read;
- dependent steps keep their order (pitch after height, quantities after attributes).

`backend/src/ai/outlineProviders.js` holds the providers; `concurrency.js`
the limiter, rate limiter and the traced fetch that counts requests per run.

### Missing or unusable address: ask the customer, never estimate
Elliot's rule (13 Dec 2026): an address with no street number, or one the
geocoder cannot place, is never guessed around. The run stops before any
measurement as `needs_input` with `needs.items[0].attribute === 'address'`
and a drafted `needs.customerMessage` (signed Elliot) asking for the full
street address; staff send it from the job, and `resume` with
`{ address }` measures and quotes once the customer replies.

### When unsure: a labelled best guess (default)
Elliot's rule (13 Dec 2026): when storeys, a footprint or a count cannot be
established, make the best guess available and let the quote say so. The
assess stage calls `estimateUnknowns` (propertyAssessment.js): storeys from
the enquiry text, else from the footprint (under 110 m² reads as two storey),
else one; a perimeter from the footprint (a footprint over 350 m² is treated as
merged buildings and replaced by a typical 60 m house); typical window, deck,
driveway, fence and panel counts. Every guess is `status: 'estimated'`,
`source: 'duet_estimate'`, 35 % uncertainty, never cached as a measurement.
The saved quote's special instructions and assumptions start with
`ROUGH ESTIMATE: … Final price to be confirmed on the day before work starts.`
Pass `inputs.estimate: false` to get the stop-and-ask behaviour below instead.

### Visual inspection in one pass
When storeys (or the footprint) cannot be established from data, the run
stops with `needs_input` and `needs.assessmentPass`: five Google Earth camera
URLs (top-down and four elevations) for one look. The answer comes back via
`resume` as `{ storeys: 2, storeys_source: 'visual_check' }` or a traced
`{ perimeter_m, footprint_m2, measurement_source: 'google_earth_trace' }`;
both are recorded with their own provenance and a verification date, never as
LINZ data, and no guess is ever substituted.

## 3. Verification

`backend/src/ai/quoteWorkflow.test.js` (9 tests) and the existing suites:

- cold run: start returns `running` before the stages finish; one assessment, one quote, one transfer; read-back checks status, total and line count; 3 external requests, all in the assess stage, concurrent;
- cached-property run: a second lead at the same property reuses the assessment with **0** external requests while the pricing engine still runs; an uncovered service forces a new measurement;
- needs_input → resume: no second measurement pass; verification date recorded;
- retry after a failed save: same run resumes, no re-measurement, one quote row; a fresh run for the same job reuses the existing Duet quote;
- partial failures: ServiceM8 down → failed at transfer with `quoteSaved: true, transferQueued: false`; not connected → succeeded with `transferSkipped`; worker failure → failed at verify with `transferQueued: true, transferVerified: false`; amount mismatch on read-back → failed, not verified;
- provider failure falls through to the next outline source; a lead pin saves the geocoder call;
- cache suitability, invalidation and price stripping; limiter and rate-limiter bounds.

Backend suite at commit time: 713 tests, 0 failures (`npm --prefix backend test`). No frontend file changed.

## 4. Before / after

**Measured** (manual run above vs the new assessor against the live providers
on 13 Dec 2026, no LINZ key, from this machine):

| Stage | Manual (measured) | Orchestrated (measured where marked) |
|---|---:|---:|
| Find lead | 27 s | 2 Supabase round trips — not timed live (no backend DB from this session) |
| Geocode + measure | 387 s | **2.06 s** cold for 1 Kearns Drive (Nominatim 0.6 s ‖ ArcGIS 0.25 s ‖ Overpass 1.9 s), 3 requests; **1.9 s** with the lead pin, 2 requests; **0 requests** on a cache hit (unit test) |
| Storeys | 34 s | 0 s when LiDAR, OSM levels or the cache answer; otherwise one `needs_input` round with five prepared views (the person's reading time is the cost; no navigation set-up) |
| Price + save | 159 s | engines in-process plus 3–4 Supabase writes — not timed live |
| Transfer + verify | 45 s | unchanged worker (25 s measured live today) + 2 read-back requests |

External requests, cold: manual ≈ 20 attempts across providers, Earth and the
workspace; orchestrated **3** property requests (+ 2 ServiceM8 read-back
reads, + the handoff worker's own writes). Cached property: **0** property
requests.

**Targets, not measurements:** end-to-end under 60 s for a cold run whose
storeys are known from data (dominated by the 25 s handoff worker), under 40 s
for a cached property, and one human round of about a minute when a visual
pass is needed. These cannot be measured until the branch and migration
`20261217090000_duet_quote_workflow.sql` are deployed; the live totals in the
table are for the stages that could be exercised from here.

## 5. Gaps and honest limits

- 1 Kearns Drive still has no outline in LINZ, its mirror or OSM: the cold run stops at `needs_input` asking for a traced perimeter/footprint (and storeys). The workflow removes the set-up cost of that pass; it does not remove the pass.
- Windows and other count-based services still need a person's count; the run stops rather than guessing.
- Nominatim returns both units at 40 Eversleigh Road, so that address is reported ambiguous until the unit is given, which is the correct outcome.
- Supabase round-trip counts are by design (2 in load, 3–4 writes); they were not timed from this session.
- Read-back uses `total_invoice_amount` from `/job.json`; a ServiceM8 account that discounts at job level would show a difference and fail verification loudly rather than pass silently.

## Estimate, do not ask (16 Dec 2026)

A new lead is never held to ask the customer for storeys or measurements. When the imagery cannot settle a detail, `stepAssess` fills it with `estimateUnknowns()` (labelled `estimated`), records every assumption on the journey (`assessment.assumptions`) and prices straight away. The `send_quote` approval card shows the address with aerial and Street View links, each line with what it was measured or estimated from, the assumptions, and editable prices; `Send quote` creates the TurnKey quote, queues the ServiceM8 handoff and emails the customer, with the assumptions stated beside the price. Staff price edits are applied to the stored quote before any of that happens, so the record, the ServiceM8 lines and the email agree.

### Delivery through ServiceM8 (default)

`Send via ServiceM8` on the approval card creates the TurnKey quote, queues the ServiceM8 handoff (client, contacts, lines, PDF), waits up to 45 s for it and returns the job link, which the dashboard opens. TurnKey emails nothing and does not mark the quote sent: staff press **Send Quote** on the ServiceM8 job, so ServiceM8 sends the quote and runs its follow-up automation. `deps.quoteDelivery = "email"` restores TurnKey emailing the quote itself.
