# Duet without paid AI

Routine quoting and booking run on deterministic code and editable templates.
Paid inference is a separate, opt-in provider that is off unless configured.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `DUET_AI_PROVIDER` | `none` | `none`: no paid calls anywhere. `anthropic`: Claude reads unusual emails and photos; needs `ANTHROPIC_API_KEY`, otherwise falls back to `none` at startup with a logged reason. |
| `DUET_AI_COMPOSE` | `templates` | Customer messages always come from templates unless this is `llm` and the provider is on. |
| `DUET_AI_MAX_CALLS_PER_DAY` | `200` | Hard cap on paid calls per day when the provider is on; further calls fail closed (`AI_LIMIT`) and the journey escalates instead of retrying. |
| `FRONTEND_URL` | `https://turnkeycrm.net` | Origin of the public pages, used in clarification and slot links. |
| `LINZ_API_KEY` | unset | Free LINZ Data Service key for NZ building outlines, addresses and parcels (CC BY 4.0). Without it the ArcGIS mirror of the same outlines and OSM are used. |
| `LINZ_BASEMAPS_KEY` | unset | Free LINZ basemaps key for aerial tiles (operator review only). |
| `GOOGLE_MAPS_SERVER_KEY` | unset | Street-level imagery for per-elevation storey review. Paid per image after Google's monthly credit, so leave unset unless chosen. |

With no `DUET_AI_PROVIDER`, startup logs the resolved mode; nothing crashes, nothing
retries an unavailable provider. `AI_DISABLED` errors are permanent, so the worker never
re-queues them. The Operations tab shows the mode and the paid-call counters;
`GET /api/ai/ai-usage` returns them.

## What is deterministic

| Step | Code | Notes |
| --- | --- | --- |
| Validate an enquiry | `deterministicTriage.js`, `clarifications.js` | Auto-replies are spam; prompt injection is flagged; a new email is a new enquiry needing address and services. Free-text replies during a journey are **never** interpreted: they escalate to a person. |
| Service identification | lead payload `requestedServices` and the booking form picker | No keyword guessing of services from prose. |
| Property details | booking form `propertyDetails` → `factsFromPropertyDetails` | Unit, storeys (one/two/three+/split/unsure), rear lower level, access, detached buildings. Tagged `customer_reported`, never verified. |
| Measurements | `assessor.js` with LINZ / ArcGIS / OSM outlines, `propertyCache` | Footprint, perimeter and roof area from outlines with provenance and uncertainty; wall area and storeys are never inferred from a footprint. |
| Storeys | `storeys.js` per elevation | From customer answers and structured records only when no imagery provider is configured; unknown → clarification question, never a default. |
| Prices, GST, costs, margins | `TK_PRICING`, `TK_COST` via `sharedEngines.js` | Business `pricing_config` first, engine defaults otherwise. |
| Duration | `durationModel.js` planning rates | Replaced only by a promoted model. |
| Availability | `scheduling.js`, `sm8Booking.js` | Interval overlap across staff, vehicles, travel and buffers, re-checked against ServiceM8 at booking. |
| Weather | Open-Meteo | If the forecast is unavailable the booking stays unconfirmed and escalates (`weather:` approval). |
| Customer messages | `templates.js` | Eight editable templates; a missing required value refuses the send (`TEMPLATE_INCOMPLETE`). |
| Customer answers | `clarify.html` + `/api/ai/clarify/:token` | Random single-use 14-day tokens; validated structured answers resume the same journey through the durable worker. Quote acceptance and slot selection links are the only authoritative signals. |

## Templates

Kinds: `acknowledgement`, `questions`, `intake_link`, `nudge`, `quote`, `slots`,
`confirmation`, `reschedule`. Defaults live in `backend/src/ai/templates.js`; per-business
overrides in `ai_message_templates` (edited in Duet → Operations → Message templates, or
`PUT /api/ai/templates/:kind`). Only the default's placeholders are allowed.

## Secure forms

`ai_clarifications` holds one row per form sent. The public page `clarify.html` fetches
the fields for its token, posts validated answers once, and the backend applies them with
`engine.onStructuredAnswers` and wakes the worker. Repeat submissions get 409, expired
tokens 410. The public routes are rate limited per IP.

## Free data sources and their terms

| Source | Terms | Key | Rate | Caching |
| --- | --- | --- | --- | --- |
| LINZ Data Service (building outlines, addresses, parcels) | CC BY 4.0, attribute "Sourced from LINZ. CC BY 4.0" | Free account key | 8/s, 4 concurrent (self-imposed) | Allowed; `propertyCache` keeps outlines per address |
| ArcGIS mirror of LINZ outlines (`services.arcgis.com`) | Same CC BY 4.0 data | None | 4/s, 2 concurrent | Allowed |
| OpenStreetMap via Overpass | ODbL; attribute "© OpenStreetMap contributors" | None | 1/s, fair use | Allowed with attribution |
| Nominatim (geocoding fallback) | 1 request/s, identifying User-Agent, no bulk | None | 1/s, 1 concurrent | Allowed |
| Open-Meteo | Free for **non-commercial** use; commercial use needs a paid plan (from about €29/month) | None | 10k/day free | Forecast cached per day |
| Google Street View Static | Paid after monthly credit | `GOOGLE_MAPS_SERVER_KEY` | Google quota | Not cached (terms) |

Open-Meteo's non-commercial clause is a decision for the owners: use the paid API plan,
switch to MetService's commercial API, or keep the weather gate as "not checked" (the
booking then escalates for a person to confirm).

## Operations endpoints

| Route | Purpose |
| --- | --- |
| `GET /api/ai/ai-usage` | Provider mode and paid calls today / this month |
| `GET`/`PUT /api/ai/templates[/:kind]` | Template defaults, overrides, allowed placeholders |
| `GET /api/ai/import/report` | Historical import statistics (usable priced lines, measured quantities, verified durations, flags, duplicates); no customer contact |
| `GET /api/ai/settings/review` | Nova's effective rates, costs, GST, productivity, hours and buffers with their source and flags |
| `POST /api/ai/validation/historical` | Re-runs assessment and quoting over recent real jobs without sending or booking anything; saves to `ai_validation_runs` |
| `GET`/`POST /api/ai/clarify/:token` | Public clarification and slot forms |

## Tests

`npm --prefix backend test` (761 passing) and `node --test tests/*.test.cjs` (463 passing;
`settings-save-audit` is timing sensitive under a full parallel run and passes alone).
`noPaidAi.test.js` covers the provider gate, templates, deterministic triage, form
validation and tokens; `journey.test.js` covers the whole no-AI path, including the weather
gate and free-text escalation; `aiRoutes.test.js` asserts route registration and that the
provider is off at startup with no configuration.
