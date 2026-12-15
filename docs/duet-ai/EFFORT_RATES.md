# Duet effort-based pricing

Duet prices a job from its measured size and the effort it takes, not from
historical medians, the cost-plus-margin model, or the public rate card. Both
of those ran 30–200% above Nova's actual prices on big roofs and two-storey
homes when tested on 15 Dec 2026.

    line price incl. GST = setup + rate × quantity × storeyFactor^(storeys − 1), at least `min`

| Service | Unit | Setup | Rate | Storey factor | Minimum |
| --- | --- | --- | --- | --- | --- |
| House wash | m of wall perimeter | $330 | $1.90 | 1.9 | $350 |
| Roof treatment | m² roof surface | $190 | $0.50 | 1.0 | $250 |
| Exterior windows | m of wall perimeter (a customer count is taken as 4 m each) | $130 | $1.20 | 1.3 | $140 |
| Gutter clean | m of gutter | $100 | $1.00 | 1.2 | $130 |
| Spider treatment | m of wall perimeter | $90 | $0.80 | 1.2 | $120 |
| Driveway / paths | m² | $0 | $4.00 | 1.0 | $150 |
| Patio, deck | m² | $0 | $6.00 | 1.0 | $150 |
| Fence | m | $0 | $4.00 | 1.0 | $150 |

Review floor: a quote is flagged `below_minimum_margin` only when its operating margin
is more than 5 points under the business target margin (40% for Nova, `ai_global_controls`).

Package discount: 10% off two services, 15% off three or more, matching Nova's
public offer. Minimum call-out $120.

## How the rates were fitted (15 Dec 2026)

200 ServiceM8 jobs (100 completed, 100 most recent quotes) were pulled with
their line items; 167 had a real map pin and a measurable building outline
(ArcGIS/LINZ outlines around the pin). Prices are the ServiceM8 line totals
incl. GST. Storeys were unknown for almost every job, so the fit describes the
mix Nova actually quotes (mostly single storey); the storey factors come from the
owner's corrections below.

| Service | Lines | Size band → median price | Fitted line |
| --- | --- | --- | --- |
| House wash | 123 | <50 m $400 · 50–70 m $450 · 70–90 m $500 | $400 + $0.84/m (median error 12%) |
| Roof treatment | 36 | 120–180 m² $282 · 180–250 m² $274 · 250–350 m² $325 | $192 + $0.42/m² (15%) |
| Exterior windows | 35 | 50–70 m $220 · 70–90 m $205 | $224 + $0.15/m (20%) |
| Gutter clean | 13 | 50–70 m $150 · 70–90 m $102 | flat ~$130 (22%) |
| Spider treatment | 7 | ~$150 | too few to fit |

Jobs above 90 m of perimeter were mostly multi-unit sites measured as one
building, so the top bands were ignored. The defaults sit on the band medians
for single-storey homes and reach the owner's two-storey figures through the
storey factor.

## Calibration points (owner corrections, 15 Dec 2026)

| Property | Measured | Owner's price | Model |
| --- | --- | --- | --- |
| 15 Seaview Rd, Remuera, 2 storey | house wash 90 m | $650–700 | $655 |
| | roof treatment 380 m² | $400–500 | $380 |
| | windows (90 m, 2 storey) | ~$250 | $270 |
| 22 Kohimarama Rd (3 washable walls) | house wash 74 m | $400–450 | $471 |
| | gutters 74 m | a bit under $190 | $174 |
| 31 Clonbern Rd, Remuera (four-unit block) | house wash 118 m | $450–500 | $554 |
| | roof treatment 508 m² | $300–350 | $444 |
| | driveway ~75 m² (measured by eye) | ~$300 | $300 |

31 Clonbern is a block of four units measured as one building, so its two
model figures are expected to run high: the real fix is the building-scope
clarification, not the rates. Driveways, decks and fences are not measured yet,
so those lines are only priced when a quantity is supplied.

Windows cannot be counted from above, so a quote always includes an **estimated** window
line priced from wall length (owner decision, 15 Dec 2026); a customer-reported count
replaces it. `GET /api/ai/linz/status` reports which LINZ layers the key can query.

## Tuning

Override any value per business in `businesses.pricing_config.duet_effort_rates`,
for example `{"house_wash": {"rate": 2.2}}`. Unlisted fields keep the defaults.
Re-run the fit after collecting storeys on new jobs: the storey factor is the
least certain number in the table.
