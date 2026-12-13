# Duet AI automation: architecture and data audit

Prepared 13 December 2026 on branch `worktree-duet-ai-automation` (from `origin/main` at `0e9e5eb`). Nothing in this audit was deployed. No live writes were made to ServiceM8, Xero, Gmail or Supabase.

"Duet" is the TurnKey codebase in `~/Projects/TurnKey`. This document uses both names for the same thing.

## 1. What already exists

| Area | Existing implementation | Reuse for AI work |
| --- | --- | --- |
| Frontend | Plain HTML/JS/CSS, no build step. `index.html` is the staff workspace; views are `<section id="view-*">` switched by `switchView()`. Modules attach to `window.TK_*`. Design tokens are in `tokens.css` and `DESIGN.md`. | The new **Duet AI** view is its own module (`ai-dashboard.js`/`.css`). Only the nav button, section and view allowlist change in `index.html`. |
| Backend | Express on Render (`backend/src/index.js`). Each feature is an `installX(app, deps)` module. `requireBusiness` resolves the business from the Supabase session server-side. | `installAiAutomation()` follows the same pattern. |
| Database | Supabase Postgres with RLS. `current_business_id()` / `current_business_role()` helpers. Sensitive tables are service-role only, with transactional RPCs. | New `ai_*` and `ml_*` tables follow the same rules (tenant read, backend writes). |
| Durable jobs | `integration_tasks` + `claim_integration_task()` (leases, `unique(business_id, kind, dedupe_key)`). | The idempotency pattern is reused. AI actions use their own `idempotency_key` uniqueness. |
| Email | Gmail OAuth (`providers/gmail.js`), 90-second background sync into `emails` (unique on account + message id), customer matching by address, `customer_reply` notifications. Sending via `/api/email/send`. | Triage reads the `emails` table. It doesn't add a second Gmail poller. |
| ServiceM8 | `salesPlatform.js`: OAuth/API key connection, paged `listRemote`, 15-minute `dispatch-reconcile-v3` import of jobs, activities, materials, staff and companies into `calendar_events`/jobs. Idempotent handoff of won quotes. | Historical import reuses the authenticated paged reader (read-only). |
| Pricing | `pricing-engine.js` (customer rates, GST-inclusive). `cost-engine.js` (wages, chemicals, travel, equipment, consumables, overheads; margins on ex-GST revenue). `businesses.pricing_config`. | The AI quote engine uses the configured costs. It doesn't hard-code a second cost model. |
| Quote learning | `pricingLearning.js` + `pricing_learning_observations`: explainable, shrunk median ratio calibration. Only finalised quotes with explicit reasons train. Margin floor enforced. | Kept as is. The new historical price model is a separate, read-only estimate shown beside it. |
| Actual work time | `job_work_logs` (worker-submitted start/end), `equipment_usage`, overlap rejection, idempotent submission ids. | **The only source of verified actual durations today.** |
| Measurement | `measure.html`/`measure.js`, `measurement-editor.js`, Google Earth Chrome extension (manual tracing, 2D/3D). | **This is the drawing map.** Duet doesn't build a second one. Traced measurements are stored in `property_measurements` with source `manual_google` and provenance `measured`; nothing is extracted from Google imagery for training. |
| LLM | `ANTHROPIC_API_KEY` is used only by `/api/ai/marketing` (raw `fetch`). | The same server-side key is used for email triage and drafting. |
| Weather | `post-office-weather.js` (Open-Meteo daily forecast, rain/wind/thunderstorm thresholds set in Post Office weather planning). | Reused on the server by `backend/src/ai/weatherProvider.js` with the business's saved thresholds, at the job's location. `GET /api/ai/weather` and the slot finder use it. |
| Quote follow-ups | ServiceM8 automation: 4 emails over 14 days, Unsuccessful at day 30. | Kept in ServiceM8. Duet's `quote_followups` automation stays off so customers don't get duplicates. |

## 2. Live data audit (read-only samples, 13 Dec 2026)

**ServiceM8**
- 278 quotes in the `QUOTES:` filter.
- At least 100 completed jobs, from 7 Feb to 11 Dec 2026. `list_jobs` returns only the newest 100, so the full importer pages the API. Mean invoice is about $690.56 including GST.
- Line items are structured (`jobmaterial`: name, quantity, unit price incl. GST, 15% tax rate). Free-text descriptions vary ("Housewash", "House softwash", "House Clean"), so service categorisation needs a normaliser and a human review queue.
- Job coordinates (`lat`/`lng`) are present, which is enough for geographic clustering.
- **Critical limitation: no actual time records.** The sampled job diaries (#519, #613) show bookings and a "Job Completed" event, but no check-in/check-out. "Completion date" is when the invoice was raised (for example, #519 was booked at 10:00 and completed at 16:25 after being rescheduled three times). Booking length is the planned duration. **Neither one is a verified working time.** The importer stores them as `unverified` and never trains the duration model on them.
- Pricing history is good for the quoting model. Duration history is close to zero until staff log work in Duet (`job_work_logs`) or use ServiceM8 check-in/out.

**Xero.** Organisation `d5f3f99f-…`. The company brain notes that invoices from November 2026 onwards may be missing (sync blocked). ServiceM8 payments are the more complete revenue source for now.

**Gmail.** About 201 sent threads in hello@novaexterior.co.nz, many of them bulk outreach. That's enough to build a style guide, but outreach and customer correspondence have to be kept apart before style examples are drawn.

**Costs.** Wages come from the company brain and cost settings: Matthew $25–30/hr as a contractor, and owner labour must be set at a replacement-cost rate in settings. Chemical, fuel and equipment cost inputs come from `cost-engine.js` settings. Actual per-job chemical and labour costs are **not recorded anywhere**, so job profit can be estimated but not verified.

## 3. Property data sources: licensing

| Source | Status | Decision |
| --- | --- | --- |
| Google Maps / Earth imagery | Google Maps Platform terms prohibit extracting or deriving data from map content and using it to train ML models. Earth Pro/Web is not a licensed data API. | **Don't use for automated extraction or training.** Manual tracing by staff in the existing tool records *the staff member's measurement*. That's stored as `source = manual_google`, with no imagery retained. |
| LINZ NZ Building Outlines, LINZ aerial imagery basemaps | Published under CC BY 4.0, which allows commercial use and derivatives with attribution. | **Primary candidate for automated footprints and imagery.** Needs a LINZ Data Service API key (free) and an attribution line. Verify the licence text for the specific layers before production. |
| Auckland Council GIS open data (property boundaries, contours/LiDAR-derived elevation) | Mostly CC BY 4.0 via Auckland Council open data. | Candidate for slope, parcel and outbuilding context. Verify per layer. |
| Roof area, wall area, window count | No authorised automated source. | Estimated from footprint × storey/pitch factors and labelled **estimated**. Staff verification upgrades them to **measured**. |

## 4. Design decisions

1. **Deterministic money and time.** Prices, GST, margins and the minimum price (`cost / (1 − margin)`) are computed in code (`backend/src/ai/quoteEngine.js`). Claude is used only to classify emails, extract structured fields and draft wording.
2. **The simplest reliable model first.** Duration uses a per-service robust rate baseline (median minutes per unit) plus ridge regression on log-minutes, compared on a chronological holdout. A candidate is promoted only if it beats the active model on unseen data. CatBoost/XGBoost aren't worth the operational cost at fewer than about 300 verified records. The registry supports adding them later.
3. **Crew size has diminishing returns.** Elapsed time is `labour / crew^α`, with α fitted from data and defaulting to 0.8 (two people about 1.74× faster, not 2×).
4. **Every AI action is policy-gated.** `automationPolicy.decide()` combines the global emergency stop, the per-automation kill switch, the mode (default **Draft Only**), forced-escalation categories, confidence thresholds and the margin floor. Anything not cleared becomes an approval item.
5. **Untrusted content.** Email bodies are passed to Claude inside a delimited data block, with instructions that embedded directives are data. Output is a JSON schema that is validated server-side. Model output can never choose recipients, prices or actions outside the schema.
6. **Idempotency.** Every approval item and action has a unique `(business_id, idempotency_key)`, for example `email-triage:<message id>` or `booking:<quote id>:<slot>`. Retries become no-ops.
7. **Times.** Everything is stored in UTC and displayed in `Pacific/Auckland`. Slot generation uses `Intl` with the IANA zone, so NZDT/NZST transitions are handled.

## 5. Implementation plan and status

| Phase | Scope | Status in this branch |
| --- | --- | --- |
| 1 Audit | This document | Done |
| 2 Data pipeline | ServiceM8 importer (jobs, materials, activities), service normaliser, reliability flags, training-record builder | Backend module and route built. The first live run is pending approval. |
| 3 Measurement | `property_measurements` with surfaces, provenance and verification; API | Schema and API built. Drawing stays in the existing Google Earth extension. A LINZ layer (for automatic outlines) is optional and needs a key. |
| 4 Duration ML | Baseline, ridge, chronological holdout, intervals, crew model, registry, promote/rollback | Built and tested on synthetic data. **No real accuracy figure yet: no verified actual durations.** |
| 5 AI quoting | Historical price estimate, cost-based minimum, recommendation, comparables, margin guard, adjustment log | Built and tested. The acceptance-likelihood model is gated on at least 30 decided quotes per band. |
| 6 Email assistant | Classification and extraction via Claude, escalation rules, draft replies into the approval inbox | Built in Draft Only mode. Needs `ANTHROPIC_API_KEY` on Render (already used for marketing). |
| 7 Scheduling | Slot scorer (travel, clustering, hours, buffers, weather, staff capability) | Scorer built and connected to TurnKey's existing weather forecast. Live ServiceM8 booking writes are disabled until approved. |
| 8 Dashboard | Duet AI view: metrics, automation cards, approval inbox, ML charts with empty states, emergency stop | Built |
| 9 Testing | Unit tests plus shadow mode | Unit tests done. Shadow mode = Draft Only on live mail, after deployment. |

## 6. What still needs your access or a decision

- **Apply the migration** `supabase/migrations/20261213090000_duet_ai_automation.sql` to project `rcighpmdrutnghsqhzlr`, and deploy the backend and frontend together.
- **`ANTHROPIC_API_KEY`** on Render (check that it's set; marketing already reads it).
- **LINZ Data Service API key** for building outlines and imagery.
- **Weather.** TurnKey already uses Open-Meteo. Its free tier is for non-commercial use, so check whether your current use needs their commercial plan (from about €29 a month).
- **Routing.** Travel time currently uses distance × an Auckland average speed. Google Routes API (paid) or OSRM self-hosted would give real drive times.
- **Timesheets.** Ask the crew to log start/finish in Duet's work log (or ServiceM8 check-in) on every job. This is the single biggest blocker for duration accuracy.
- **Cost inputs.** Owner replacement wage, chemical cost per service and equipment wear need to be set in Pricing & costs.

## 7. Estimated running costs (indicative, December 2026 list prices; verify)

- Claude API: about 150 inbound customer emails a month × (classification + draft) is roughly 300 calls of about 4k input / 600 output tokens. That's on the order of NZ$5–15 a month on a Sonnet-class model.
- LINZ Data Service: free. Auckland Council open data: free.
- Weather: Open-Meteo commercial from about €29 a month, or MetService by quote.
- Routing: Google Routes about US$5 per 1,000 elements, likely under NZ$20 a month at current volume.
- Render and Supabase: within existing plans. Model training runs in-process (milliseconds at this data size).

## 8. Scientific Agent Skills review (13 Dec 2026)

The `scientific-agent-skills` library (K-Dense, v2.72.0, 177 skills, MIT) was reviewed against this project. Most of it is laboratory science. The parts that apply, and what was done:

| Skill | Finding | Applied |
| --- | --- | --- |
| `scikit-learn` (cross-validation) | Repeat visits to the same property are near-duplicates. A plain time split lets the model train on a property it is later tested on, so accuracy looks better than it is for new properties. | **Yes.** Training now uses a grouped chronological holdout (`groupedChronologicalSplit`): every record with the same `siteKey` lands on one side. `siteKey` is a truncated one-way hash of the ServiceM8 customer id; no address or name is stored. |
| `pymc` (hierarchical / partial pooling) | With 3 to 10 jobs per service, a per-service median is noisy. Partial pooling toward a prior is the standard fix. | **Yes, deterministically.** Learned per-service rates are shrunk toward the planning prior from Pricing & costs with 4 pseudo-observations: `rate = (n·observed + 4·prior) / (n + 4)`. The model records both values so the dashboard can show how far the data has moved from the prior. No PyMC dependency. |
| `geomaster`, `geopandas` | Never measure area in latitude/longitude; use geodesic maths or a local projected CRS (NZTM2000, EPSG:2193). Record CRS, source and licence with every measurement. Sentinel-2 (10 m) is far too coarse for house outlines. | **Already satisfied.** The Google Earth extension measures geodesically on the WGS84 ellipsoid (`extension/geometry.js`), and `property_surfaces` records source and provenance. Documented here; no code change. |
| `geopandas` (privacy) | Small-area location joins are re-identifying; report coarse grids. | **Already satisfied.** Training records keep location at 2 decimal places (about 1 km). |
| `shap` | Explain predictions with per-feature attributions. | **Already satisfied** for the ridge model (per-term effects in `factors`); the service-rate model is explainable by construction. |
| `statistical-power` | State the sample size behind every accuracy claim. | **Already satisfied.** Metrics carry `n`, and the dashboard refuses to show accuracy with no outcomes. |
| `statsmodels`, `timesfm-forecasting`, `aeon` | Seasonal demand forecasting is possible once two or more years of bookings exist. | **Not now.** One year of data; revisit in 2028. |
| Remaining 170 skills | Genomics, chemistry, microscopy, clinical, materials, and so on. | Not applicable. |

Citation, as the library asks when it contributes to a code release: Kassis, T., Agarwal, V., He, Y., Patel, D., & Brueckner, A. M. (2026). Scientific Agent Skills: A Library of Procedural Knowledge for Research Agents. arXiv:2609.00065. https://doi.org/10.48550/arXiv.2609.00065

**Tieline connector.** Not available in this session, so it could not be analysed. Once it appears, the first question is what data it exposes (property outlines, roof pitch, imagery licence); that decides whether it feeds `property_surfaces` as a licensed `source`.

## 9. Gap assessment for full automation (13 Dec 2026, from the code)

| Capability | What the code does today | Gap |
| --- | --- | --- |
| Enquiry intake | `emailSync.js` stores inbound Gmail into `emails` (thread_id, from, body). `aiRoutes.triageEmail` classifies and drafts, then always creates an approval item. | No journey record linking an enquiry to a customer, property, quote and booking. No automatic follow-up questions, no resume on reply. |
| Customer identity | `emailSync` matches `customers.email`; `lead-identity.js` de-duplicates intakes. | Duet doesn't create or reuse the customer and property when an enquiry arrives. |
| Quote record | The frontend writes `jobs.details.services` (`svc`, `qty`, `label`, `priceSnapshot`, `storeys`) and a `quotes` row; DB triggers (`sales_job_audit`, `sales_quote_guard`) create immutable `quote_versions` and queue a ServiceM8 draft handoff when `auto_handoff` is on. | Duet's quote recommendation is read-only. It never creates the TurnKey job/quote that the rest of the system (public page, handoff, follow-ups) keys off. |
| Sending email | `/api/email/send` (browser), `sendAutomaticFollowup` (server, with a permanent `conversation_drafts` send guard), `gmail.sendMessage`. | No server-side Duet sender with the same guard, so nothing can go out without a click. |
| Quote acceptance | `quote.html` → `respond_to_public_quote` RPC sets `quotes.status='accepted'`, job `won`, logs activity; `/api/notifications/quote-responded` notifies staff. Questions typed on the page land in `activity_log` only. | Duet doesn't watch acceptance or answer page questions. |
| ServiceM8 writes | `salesPlatform.transfer` creates company, job (Quote/Work Order), line items, PDF attachment, badges, with generation-scoped idempotent mappings. Reads of `jobactivity` (bookings) exist. | **No booking write.** Nothing creates a `jobactivity` (scheduled, staff, start/end). No reschedule or cancel write. |
| Availability | `calendar_events` holds ServiceM8 dispatch (title, start, end, `details.assignedStaffIds` as `servicem8:<uuid>`). `scheduling.findSlots` scores slots. | Slot finder isn't fed real staff, calendar or weather in any route; no reservation step; no customer choice flow. |
| Property assessment | `property_measurements`/`property_surfaces` store traced quantities with provenance. The Google Earth extension measures geodesically. `TURNKEY_MAPS_KEY` is a browser Maps key. | No automatic measurement at all. No address → parcel → building outline lookup, no height or pitch, no imagery analysis, no evidence or uncertainty per attribute, no validation data. |
| Autonomy | `decide()` gate; Draft only default; autonomous locked; `AI_ALLOW_AUTONOMOUS_SEND` env hard-stop. | Every ordinary action still lands in the inbox. Escalation lists and caps aren't editable. Nothing explains which setting is blocking. No spend limit. |
| Learning | Verified-only training, grouped holdout, promote-if-better, rollback. `/ml/outcome` manual. | Outcomes aren't captured automatically from work logs; scope changes aren't recorded. |

Decisions taken for the build that follows:
- One `ai_journeys` row per enquiry drives a resumable state machine; every step is idempotent and logged.
- Duet creates the same TurnKey customer/job/quote rows the frontend would, so the existing public quote page, handoff trigger and follow-ups work unchanged.
- Property data comes only from LINZ (addresses, parcels, building outlines, LiDAR, aerial basemap; all CC BY 4.0) plus customer photos and answers. Google imagery is never used for extraction.
- Bookings are written to ServiceM8 as scheduled `jobactivity` rows after a local reservation and a live overlap re-check.

## 10. Full workflow build (14 Dec 2026): what works, evidence, limits, activation

### 10.1 What now runs end to end (in code, tested with fakes)

`backend/src/ai/journey.js` is a resumable state machine, one row in `ai_journeys` per enquiry:

```
new → identified → (awaiting_info ⇄) assessing → quoting → quote_sent → accepted
    → slots_offered → booking → confirmed            any state → escalated | failed (retry) | declined | closed
```

Each step records itself under `data.steps` before acting, so a crashed or duplicated run never repeats a send or a booking. Every outward action passes through one gate (`automationPolicy.gateAction`): `execute` performs it now, `approve` parks it on the journey and raises an inbox item, `blocked` stops. Approving an inbox item makes the engine perform that exact action (with any edits) and continue.

| Stage | How it is done | Module |
| --- | --- | --- |
| Inbound email → journey | Worker reads new received Gmail rows, filters obvious non-customers, finds the journey by thread or sender, de-duplicates by email id | `aiJourneyRoutes.tick`, `journey.onInboundEmail` |
| Classify and extract | Claude structured output; now also reads *replies*: chosen appointment option, accept/decline, answers to the specific questions we asked, added services, photos | `emailAssistant.triage` (`reply` block) |
| Identify customer | Existing customer by email, or a new `customers` row | `quoteRecord.resolveCustomer` |
| Ask for missing details | At most two rounds; nudge after 3 days; close after 14 | `journey.askCustomer`, `stepAwaiting` |
| Assess the property | LINZ address → parcel → building outlines → LiDAR height; aerial tile read by Claude vision for *inferred* attributes only | `linz.js`, `propertyAssessment.js` |
| Quote | Shared cost/pricing engines via the existing `recommend()`; measurement uncertainty propagated to a price/duration ± | `journeyDeps.quote.build` |
| Create records | Same `quotes` + `jobs` rows the frontend writes → public quote page, `quote_versions`, ServiceM8 handoff trigger all work unchanged | `quoteRecord.createQuote` |
| Send email | Server-side Gmail with a permanent `conversation_drafts` send guard; `emails` row written so Conversations shows it | `outbound.js` |
| Acceptance | Email ("yes please") or the public quote page (`quotes.status = accepted`, polled by the worker) | `journey.onQuoteAccepted` |
| Offer times | Existing `findSlots` with crew profiles (`ai_staff_profiles`), calendar events, Duet reservations, weather, preferences | `journeyDeps.slots.find` |
| Book | Local reservation (`ai_bookings`, unique per crew member and start) → ServiceM8 job must exist → live `jobactivity` overlap re-check → `POST /jobactivity.json` per crew member → TurnKey job marked scheduled | `sm8Booking.js` |
| Confirm | Confirmation with preparation steps per service; only after the ServiceM8 write succeeded | `journey.stepConfirmed` |
| Questions, scope changes, cancel, reschedule | Answered from facts; scope change re-quotes (replaces the unaccepted quote); cancel/reschedule releases only this journey's activities | `journey.handleInbound`, `handleCancellation`, `handleReschedule` |
| Outcomes | Crew timesheets (`job_work_logs`) vs the journey's predicted duration → `ml_predictions`; invoice timestamps are never used | `aiJourneyRoutes.captureOutcomes` |

Scenario tests (`backend/src/ai/journey.test.js`, 15) cover: straightforward enquiry → booking with no approvals; missing address; assessment gap answered by the customer; unassessable property escalates; duplicate email delivery; second enquiry joins the open journey; question answered then scope change re-quotes; slot taken while deciding (re-offer, nothing confirmed); ServiceM8 failure (recoverable `failed` state, retried by the worker, customer never told "confirmed"); no feasible slot; Draft-only parking and approval with edits; complaints and injection attempts; cancellation after confirmation; silent customer nudged then closed. `booking.test.js` (9) covers the reservation, live clash, double-reservation race, partial write failure, pending handoff, cancellation scope, the gate and the readiness list. `assessment.test.js` (9) covers address parsing, geodesic measurement (rectangle within 1%), LiDAR storey inference and its ambiguity handling, units and multiple buildings, missing outlines, uncertainty rules and the validation verdicts. Database tests (7, PGlite) cover the new tables' constraints, the no-double-booking index and owner-only activation.

### 10.2 Property assessment: demonstrated vs estimated vs unsupported

Every attribute is stored in `ai_property_attributes` with value, unit, status (`measured | inferred | customer_reported | unknown`), source, capture date, uncertainty, evidence and the services it is reliable for.

| Attribute | Status today | Source | Honest note |
| --- | --- | --- | --- |
| Footprint, perimeter, building count, parcel area | **measured** | LINZ Building Outlines, Primary Parcels (geodesic) | ±5–8%: eaves and small annexes may be in or out of the outline; outline capture dates are 2016–2023 depending on area |
| Roof footprint | measured; **roof surface inferred** | footprint ÷ cos(pitch) | pitch is the dominant unknown; LiDAR 1 m DSM gives a lower bound only |
| Storeys | inferred (LiDAR ridge height) or customer-reported | DSM−DEM | split levels and high-stud single storeys are ambiguous; the engine asks rather than guesses |
| Driveway, deck, fence (visible) | inferred, wide bands (±35–40%) | aerial tile read by Claude vision | always confirmed with the customer before quoting |
| Windows, wall materials, condition, hidden sides | **unknown** until a photo or answer | customer | aerial data shows roofs and ground, not walls |

**Accuracy evidence: none yet.** The validation harness (`validation.js`, Go live tab) exists and gates autonomy, but no verified property has been entered and no LINZ key is configured, so every service's measurement verdict is `unsupported`. Nothing in the product claims otherwise: `requireValidatedMeasurement` keeps quotes in the inbox until an evaluation-set run shows p90 error inside the service tolerance (house wash ±15%, roof ±15%, driveway ±20%, deck ±25%, fence ±20%, gutters ±15%). Minimum 8 evaluation properties per attribute.

### 10.3 Limitations and external dependencies

- **LINZ keys.** `LINZ_API_KEY` (free, data.linz.govt.nz) for addresses, parcels, outlines and the raster query; `LINZ_BASEMAPS_KEY` for aerial tiles. Layer ids default to 105689 / 50772 / 101290 / 106410 / 106411 and must be checked against the catalogue (`LINZ_LAYER_*` env overrides). LiDAR DSM coverage is not complete across Auckland.
- **Claude.** `ANTHROPIC_API_KEY`; spend is logged per call in `ai_spend_log` and capped by `monthly_spend_limit_nzd`.
- **Gmail sender.** A connected Gmail account for the business; choose it in Go live (`sender_user_id`) or it falls back to the follow-up sender.
- **ServiceM8.** Booking needs the ServiceM8 job to exist: the TurnKey handoff creates it (auto-handoff on, or `ensureHandoff`). Booking writes `jobactivity`; the live re-check reads that staff member's day. ServiceM8 keeps sending its own quote follow-ups; Duet's stay off.
- **Crew timesheets.** Duration learning needs `job_work_logs` from the crew app. Without them no outcome is recorded and the duration model stays a planning prior.
- **Weather.** Open-Meteo via the existing TurnKey provider (non-commercial tier).
- **Not built:** SMS channel, phone enquiries, multi-site commercial scoping (always escalated), rescheduling another customer's booking (never done), image upload from customers into the assessment (photos are counted and asked for, not analysed).

### 10.4 Deployment and configuration

1. Apply `supabase/migrations/20261214090000_duet_ai_journeys.sql`.
2. Deploy the backend with `ANTHROPIC_API_KEY`, `LINZ_API_KEY`, `LINZ_BASEMAPS_KEY`; optionally `AI_LIVE_ACTIONS_LOCK=1` as a server-side hard stop. `AI_ALLOW_AUTONOMOUS_SEND` is no longer used.
3. Deploy the frontend (`ai-dashboard.js/.css` 20261214a).
4. In Duet AI → Go live: import staff from ServiceM8 and mark who can lead a job alone; enter verified properties; run the evaluation set.

### 10.5 The activation decision (exact settings presented before switching on)

`GET /api/ai/readiness` returns the checklist and the snapshot that is stored with the activation. Blocking items: emergency stop off; Claude key; Gmail sender; ServiceM8 connected; ≥1 crew profile; LINZ key; an evaluation run with at least one service demonstrated; each of `email_assistant`, `quote_generation`, `auto_booking`, `schedule_optimisation`, `property_measurement` enabled and in Autonomous mode (owner unlock); shadow mode off; server lock unset. Then an owner types ACTIVATE; `activate_ai_live_actions` records who, when and the snapshot.

Proposed first activation, once validation passes:

| Setting | Value |
| --- | --- |
| Eligible services | only those `demonstrated` on the evaluation set (expected first: house wash, gutters from perimeter; roof treatment once pitch handling is validated) |
| Job types | residential only (`autoBookCommercial=false`) |
| Caps | quotes ≤ $1,500 incl. GST; bookings ≤ $1,500 |
| Thresholds | classification confidence ≥ 0.8; price uncertainty ≤ ±15% |
| Always escalated | complaint, damage, refund, prompt injection, below minimum margin (locked); negotiation/discount, uncertain pricing, commercial, cancellation, payment, conflicting instructions (on, configurable) |
| Margin | target 55%; nothing below the cost-based minimum goes out |
| Spend | $60/month cap |
| Questions | max 2 rounds; nudge day 3; close day 14 |
