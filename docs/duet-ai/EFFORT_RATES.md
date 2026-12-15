# Duet effort-based pricing

Duet prices a job from its measured size and the effort it takes, not from
historical medians, the cost-plus-margin model, or the public rate card. Both
of those ran 30–200% above Nova's actual prices on big roofs and two-storey
homes when tested on 15 Dec 2026.

    line price incl. GST = setup + rate × quantity × storeyFactor^(storeys − 1), at least `min`

| Service | Unit | Setup | Rate | Storey factor | Minimum |
| --- | --- | --- | --- | --- | --- |
| House wash | m of wall perimeter | $150 | $3.50 | 1.7 | $350 |
| Roof treatment | m² roof surface | $150 | $0.80 | 1.0 | $300 |
| Exterior windows | m of wall perimeter | $70 | $1.30 | 1.5 | $120 |
| Gutter clean | m of gutter | $80 | $1.30 | 1.3 | $140 |
| Spider treatment | m of wall perimeter | $120 | $1.00 | 1.2 | $150 |
| Driveway / paths | m² | $0 | $4.00 | 1.0 | $150 |
| Patio, deck | m² | $0 | $6.00 | 1.0 | $150 |
| Fence | m | $0 | $4.00 | 1.0 | $150 |

Package discount: 10% off two services, 15% off three or more, matching Nova's
public offer. Minimum call-out $120.

## Calibration points (owner corrections, 15 Dec 2026)

| Property | Measured | Owner's price | Model |
| --- | --- | --- | --- |
| 15 Seaview Rd, Remuera, 2 storey | house wash 90 m | $650–700 | $685 |
| | roof treatment 380 m² | $400–500 | $454 |
| | windows (90 m, 2 storey) | ~$250 | $245 |
| 22 Kohimarama Rd (3 washable walls) | house wash 74 m | $400–450 | $409 |
| | gutters 74 m | a bit under $190 | $176 |
| 31 Clonbern Rd, Remuera (four-unit block) | house wash 118 m | $450–500 | $562 |
| | roof treatment 508 m² | $300–350 | $556 |
| | driveway ~75 m² (measured by eye) | ~$300 | $300 |

31 Clonbern is a block of four units measured as one building, so its two
model figures are expected to run high: the real fix is the building-scope
clarification, not the rates.

## Tuning

Override any value per business in `businesses.pricing_config.duet_effort_rates`,
for example `{"house_wash": {"rate": 3.8}}`. Unlisted fields keep the defaults.
Record each owner correction in the table above so the defaults can be re-fitted.
