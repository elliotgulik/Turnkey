# Service price study: every ServiceM8 quote vs the engine

Generated 13 Dec 2026 from all priced line items in ServiceM8: 100 most recent
Completed jobs, 22 Work Orders, 100 most recent Unsuccessful quotes and the 100
most recent open Quotes (488 lines on about 300 jobs, Feb to Dec 2026). Each
quoted address was measured from its OpenStreetMap ground-floor outline (nearest
building of 40 m2 or more within 35 m of the ServiceM8 geocode; ODbL). Prices
are line totals incl. GST. Won = completed or work order; lost = unsuccessful.

The data, with no customer names or addresses, is checked in as
`docs/duet-ai/quote-benchmark.json`, and `backend/src/ai/pricingBenchmark.js`
scores any `pricing_config` against it (see "Repeatable check" below).
Companion files: COMPLETED_JOB_RATES.md and WORK_ORDER_RATES.md.

## What the quotes say

### Won and lost quotes are priced the same

| Service | Won n | Won median | Lost n | Lost median | Open n | Open median | Win rate (decided) |
|---|---|---|---|---|---|---|---|
| House wash | 89 | $450 (IQR 400-530) | 81 | $450 (400-500) | 40 | $450 | 52% |
| Roof treatment | 27 | $300 (263-348) | 32 | $300 (298-355) | 13 | $300 | 46% |
| Exterior windows | 23 | $200 (178-240) | 42 | $200 (186-228) | 11 | $210 | 35% |
| Gutters | 11 | $150 (108-190) | 11 | $150 (122-190) | 2 | $158 | 50% |
| Deck | 13 | $180 (120-270) | 13 | $140 (60-200) | 6 | $183 | 50% |
| Driveway | 11 | $300 (185-370) | 17 | $270 (140-320) | 4 | $285 | 39% |
| Fence | 6 | $150 (113-210) | 5 | $150 (120-200) | 0 | - | 55% |
| Interior windows | 0 | - | 2 | $110 | 3 | $180 | - |
| Patio | 0 | - | 9 | $90 (80-200) | 0 | - | 0 of 9 |
| Paths | 0 | - | 4 | $105 | 0 | - | 0 of 4 |
| Spider treatment | 1 | $100 | 1 | $175 | 1 | $150 | - |
| Solar panels | 1 | $206 | 3 | $120 | 0 | - | - |
| Pergola / louvres | 0 | - | 3 | $90 | 0 | - | - |

The medians for won and lost house washes, roofs, windows and gutters are
identical. The price level of a line is not what decides a quote at Nova's
current prices; the mix and the total are.

### Win rate by job total and by mix

| Quote total | n decided | Won | Win rate |
|---|---|---|---|
| under $400 | 20 | 12 | 60% |
| $400-499 | 31 | 24 | 77% |
| $500-599 | 36 | 20 | 56% |
| $600-799 | 44 | 17 | 39% |
| $800-999 | 27 | 13 | 48% |
| $1000 and over | 31 | 12 | 39% |

Single-service quotes win 65% (n=69); multi-service quotes win 44% (n=120).
Quotes with four or more lines are mostly lost. Several lost replies name a
cheaper competitor ("everything done for $550", "$800 more than competitors",
"double what I normally pay"), always on multi-service quotes over $1,000.

Per-line bands with a visible pattern:

- **Exterior windows** win 57% under $150, 37% at $150-199, 26% at $200-249.
  Windows are the most-lost add-on; $200 is Nova's modal price and loses most.
- **Roof treatment** wins 75% under $250 (n=8), about 40% from $300 up.
- **Deck** at under $100 lost all 5; $100-199 won 8 of 12.
- **House wash** shows no band effect (38-62% across every $50 band).
- **Driveway** has too few jobs per band to read (n=6-8 each).

### Prices moved up during 2026

House wash median by quote month: Jul $380, Aug $400, Sep $400, Oct $500,
Nov $500, Dec $450 (n=13, 19, 14, 56, 27, 34). Any rate card fitted to the
whole year lands about $25-50 under what Nova quotes today, so the values below
are fitted to Oct-Dec 2026 quotes only (345 lines).

### Size still explains little

Across all 206 house washes with an outline, price vs perimeter has r = 0.03
(won 0.11, lost 0.07). The median house wash is $8.15/m of perimeter (Oct-Dec)
with the same spread for won and lost. By perimeter band, Oct-Dec:

| Perimeter | n | Median | IQR |
|---|---|---|---|
| under 45 m | 22 | $450 | 400-488 |
| 45-55 m | 39 | $430 | 400-500 |
| 55-65 m | 43 | $500 | 428-530 |
| 65-80 m | 33 | $480 | 450-550 |
| 80 m and over | 15 | $520 | 470-550 |

Roof treatment tracks footprint better (r = 0.47 in Oct-Dec): under 160 m2
$290-300, 200-260 m2 $330, over 260 m2 $368.

OpenStreetMap has no storey count for 211 of 213 measured houses, so storeys,
cladding condition and access, which Nova prices by eye, are invisible here.
That is the accuracy ceiling of any map-based model on this data: about half of
house washes within $50, the rest within about $100.

## Recommended values to enter in the Pricing tab

Fitted to Oct-Dec 2026 quotes, all outcomes (won and lost price alike). Scored
with `pricingBenchmark.js` on Oct-Dec rows:

| Service | Rate | Base per visit | Minimum | n | Median error | Within $50 | Notes |
|---|---|---|---|---|---|---|---|
| House wash | $3.25/m perimeter | $275 | - | 113 | $56 | 46% | storey multiplier x1.2 on the rate as now; **agreed by Elliot 13 Dec 2026**, replacing the earlier $250 base (error $63, prices $44 under current quotes) |
| Roof treatment | $0.30/m2 footprint | $255 | $280 | 35 | $40 | 57% | 13 Dec agreed $230 + $0.36/m2 scores $32 median but 51% within $50 |
| Exterior windows | - | - | $200 flat | 46 | $20 | 87% | consider $180 to lift the 26% win rate at $200-249 |
| Gutters | - | - | $150 flat | 17 | $40 | 76% | range $100-230 |
| Deck | - | - | $190 flat | 18 | $75 | 39% | $60-580; needs a size question |
| Driveway | - | - | $285 flat | 13 | $45 | 54% | $120-600; needs a size question |
| Fence | - | - | $150 flat | 5 | $60 | 40% | too few to fit |
| Interior windows | - | - | $170 flat | 5 | - | - | $100-220 |
| Spider treatment | - | - | $150-175 flat | 3 | - | - | |
| Patio | - | - | $200 flat | 5 | - | - | all 9 patio lines lost |
| Paths | - | - | $100 flat | 3 | - | - | |
| Solar panels | - | - | $115 flat | 2 | - | - | |
| Pergola / louvres | - | - | $90 flat | 3 | - | - | |

Nothing in this table is set anywhere yet. The engine on this branch supports
base and minimum per service (Pricing tab, booking page, Duet rate card); the
live app at turnkeycrm.net runs main and does not, so these values must wait
for the branch to deploy. The flat services need a measurement question in the
Duet intake (deck m2, driveway m2, fence m, window count) before a per-unit
rate can be fitted; ServiceM8 lines carry no quantities.

## Repeatable check

```bash
node backend/src/ai/pricingBenchmark.js                      # engine defaults
node backend/src/ai/pricingBenchmark.js cfg.json             # a pricing_config JSON
node backend/src/ai/pricingBenchmark.js cfg.json 2026-10-01  # Oct-Dec rows only
```

Engine defaults score $166 median error on house wash (prices $159 under
Nova) and $346 on roof treatment (prices $346 over Nova). The agreed 13 Dec
values score $63 and $31 on all rows. `backend/src/ai/ai.test.js` asserts the
dataset shape, that it holds no customer data, and that the agreed values beat
the defaults.

Caveats: ServiceM8 line names were mapped to services by hand; four
townhouse or multi-unit jobs, rural, UK/US geocodes, two-sides-only and
bottom-level-only lines are excluded from the fits via the `note` field. OSM
outlines are ground floor only. Open quotes may still convert.

## Quote workflow (Elliot, 13 Dec 2026)

The target Duet flow for a new lead:

1. Geocode the address from the TurnKey lead (LINZ address search, OSM
   fallback) and measure the building outline (perimeter, footprint).
2. Count storeys. OSM has no levels for almost every Auckland house; the
   working method is the Google Earth 3D (photogrammetry) view of the
   property, where a side elevation shows the floors. Floor area from a
   property record divided by footprint is a cross-check (1.4x or more means
   two levels on at least part of the house).
3. Fill out the quote lines from the agreed Pricing-tab values (house wash
   $275 + $3.25/m, x1.2 rate for two storeys; roof $230 + $0.36/m2 min $280;
   flat prices for windows, gutters, spider, deck, driveway).
4. Create the quote job in ServiceM8 with the full client card and the
   billing lines.
5. Send the quote from ServiceM8 (Send Quote, never a plain email).

Worked example 13 Dec 2026: rear unit at a Forrest Hill crescent, 158 m2
footprint, 58.6 m perimeter, 230 m2 floor area, two storeys confirmed in
Google Earth 3D -> house wash $505, roof $287, windows $200, gutters $150.
