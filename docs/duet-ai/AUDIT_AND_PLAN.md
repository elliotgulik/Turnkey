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
