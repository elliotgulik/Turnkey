# Completed jobs: invoiced prices vs mapped footprints

Generated 13 Dec 2026 from the 100 most recent **Completed** jobs in ServiceM8
(line items via the ServiceM8 connector) and OpenStreetMap building outlines
(Overpass API, nearest building >= 40 m2 to the ServiceM8 geocode; outlines are
largely derived from LINZ data, ODbL). Prices are invoiced line totals incl. GST.
Footprint and perimeter are of the ground-floor outline only; OSM has no storey
count for almost all of these houses, so two-storey homes read as small
footprints with high $/m.

Excluded: hotel (10), commercial (271, 404), tennis club (432), Sydney job (473),
four zero-total jobs, two rural jobs with no outline within 35 m (274, 277), and
a townhouse complex where one outline covers many units (490, 491, 492, 495).
Companion file: WORK_ORDER_RATES.md (same method on open work orders).

## Headline

| Service | n | Median price | Implied rate, median | Interquartile range |
|---|---|---|---|---|
| House wash | 71 | $450 | $7.63/m perimeter | $6.49 - $9.43/m |
| Roof treatment | 23 | $300 | $1.58/m2 footprint | $1.06 - $1.94/m2 |
| driveway | 11 | $300 | flat, no measurement | $145 - $600 |
| windows | 23 | $200 | flat, no measurement | $130 - $515 |
| gutter | 11 | $150 | flat, no measurement | $67 - $210 |
| deck | 13 | $180 | flat, no measurement | $110 - $580 |
| fence | 6 | $150 | flat, no measurement | $90 - $290 |

Engine defaults for comparison: house wash $5.00/m, roof treatment $3.50/m2,
driveway $4.00/m2.

## How much does the footprint actually explain?

| Model | House wash (n=71) | Roof treatment (n=22) |
|---|---|---|
| Correlation price vs measurement | r = 0.17 (perimeter) | r = 0.26 (footprint) |
| Rate card only (median rate x measurement): median abs error | $91 | $81 |
| Linear fit: median abs error | $69 (price = 402 + 1.08 x m) | $32 (price = 228 + 0.36 x m2) |
| Flat median price: median abs error | $60 ($450) | $35 ($300) |

A flat $450 house wash predicts the invoice better than any per-metre rate.
Perimeter bands confirm it: 0-50 m median $458, 50-60 m $415, 60-70 m $450,
70-85 m $550, 85-130 m $445. Roof treatment clusters at $250-$350 whatever the
footprint (130-170 m2 median $290; 220-400 m2 median $300).

What this means for Duet AI quoting:

- Nova's real pricing is a base price per visit with modest size adjustments,
  not a linear rate. A per-metre rate card alone will under-quote small
  two-storey homes and over-quote large single-storey ones.
- Storeys, access and condition (not visible in OSM) move price more than
  footprint. These need to come from the enquiry or a LINZ/aerial lookup.
- The pricing engine now supports a per-service **per-visit base** and
  **minimum** (Settings -> Pricing, saved as pricing_config.lineCharges), so
  a line prices as base + qty x rate, floored at the minimum. Elliot's rate
  for house wash is $3-$3.50/m; refitting the base to that on the 71
  invoices gave $250 base + $3.25/m (median error $63). The wider quote study
  (SERVICE_PRICE_STUDY.md, Oct-Dec 2026 quotes) moved the base to **$275 +
  $3.25/m** (two storey x1.2 on the rate): 60 m -> $470, 90 m -> $568, median
  error $56, since prices rose through 2026 and $250 sat $44 under current
  quotes. Roof treatment: $230 base + $0.36/m2 with a $280 minimum. Agreed
  with Elliot 13 Dec 2026 ($275 chosen over $250 the same day) as the values
  to enter in the Pricing tab once this branch is deployed; nothing is set in
  the live config yet.

## House wash: price vs perimeter (sorted by $/m)

| Job | Price | Perimeter m | Footprint m2 | $/m | Note | Address |
|---|---|---|---|---|---|---|
| 463 | $220 | 74.2 | 284 | 2.96 | partial, windows free | 30B Auckland Road, St Heliers, Auckland 1071 |
| 316 | $390 | 118.0 | 345 | 3.31 |  | 9 Glen Atkinson Street, St Heliers, Auckland 1071 |
| 519 | $400 | 86.4 | 349 | 4.63 |  | 2 Penrhyn Road, Mount Eden, Auckland 1024 |
| 336 | $250 | 53.4 | 150 | 4.68 |  | 9 Montclair Rise, Browns Bay, Auckland 0630 |
| 442 | $445 | 93.9 | 360 | 4.74 |  | 30 Bath Street, Parnell, Auckland 1052 |
| 171 | $350 | 70.0 | 234 | 5.00 |  | 15A Greenhithe Road, Greenhithe, Auckland 0632 |
| 380 | $400 | 79.2 | 255 | 5.05 |  | 6 Tainui Road, Devonport, Auckland 0624 |
| 348 | $300 | 58.7 | 164 | 5.11 |  | 131A Beach Road, Castor Bay, Auckland 0620 |
| 610 | $350 | 67.7 | 201 | 5.17 |  | 9 Quiet Street, Te Atatū South, Auckland 0610, New Zealand |
| 327 | $340 | 65.1 | 235 | 5.22 |  | 11 Ponga Street, Hobsonville, Auckland 0616 |
| 542 | $530 | 99.6 | 411 | 5.32 |  | 12A Church Street, Northcote Point, Auckland 0627 |
| 339 | $300 | 55.4 | 169 | 5.42 |  | 50 Fearon Avenue, Mount Roskill, Auckland 1041 |
| 275 | $450 | 78.8 | 242 | 5.71 |  | 10 Mount Hobson Lane, Remuera, Auckland 1050 |
| 478 | $500 | 87.4 | 334 | 5.72 |  | 18 hugh green drive |
| 335 | $360 | 62.6 | 198 | 5.75 |  | 70 Alberton Avenue, Mount Albert, Auckland 1025 |
| 426 | $450 | 73.1 | 265 | 6.16 |  | 11 Oak Manor Drive, Albany, Auckland 0632 |
| 315 | $450 | 71.8 | 245 | 6.27 |  | 18 Cleveland Road, Parnell, Auckland 1052 |
| 328 | $400 | 63.3 | 177 | 6.32 |  | 53A Olsen Avenue, Hillsborough, Auckland 1042 |
| 431 | $520 | 80.1 | 258 | 6.49 |  | 42A Park Rise, Campbells Bay, Auckland 0630 |
| 613 | $300 | 45.8 | 114 | 6.55 |  | 23 Rama Rd, Auckland, Auckland 1022 |
| 501 | $450 | 67.9 | 217 | 6.63 |  | 136 Victoria Road, Devonport, Auckland,  0624 |
| 296 | $330 | 49.3 | 122 | 6.69 |  | 94 Lauderdale Road, Birkdale, Auckland 0626 |
| 504 | $450 | 66.6 | 246 | 6.76 |  | 172 Kyle Road, Greenhithe, Auckland 0632 |
| 395 | $550 | 81.1 | 264 | 6.78 |  | 5 Miller Road, Māngere Bridge, Auckland 2022 |
| 359 | $450 | 66.0 | 197 | 6.82 |  | 3 Wellgarth St, Sandringham, Auckland 1025 |
| 350 | $400 | 58.3 | 176 | 6.86 |  | 40 Skipton Street, Māngere East, Auckland 2024 |
| 533 | $430 | 61.6 | 223 | 6.98 |  | 1 Norwood Road, Bayswater, Auckland 0622 |
| 329 | $380 | 54.3 | 164 | 7.00 |  | 440 Mount Albert Road, Mount Roskill, Auckland 1041 |
| 389 | $400 | 56.7 | 131 | 7.05 |  | 1/29 Prospect Terrace, Milford, Auckland 0620 |
| 375 | $390 | 55.1 | 154 | 7.08 |  | 26A Exmouth Road, Northcote, Auckland 0627 |
| 496 | $500 | 69.5 | 242 | 7.19 |  | 6 Sylvan Avenue East, Mount Eden, Auckland 1024 |
| 384 | $360 | 49.8 | 144 | 7.23 |  | 9 Douglas Road, Mount Eden, Auckland 1024 |
| 15 | $450 | 61.1 | 178 | 7.36 |  | 65 Beulah Ave |
| 352A | $600 | 81.0 | 213 | 7.41 |  | 6 Raetihi Cres, Mount Albert, Auckland 1025 |
| 520 | $550 | 73.5 | 302 | 7.48 |  | 38 Hepburn Street, Freemans Bay, Auckland 1011 |
| 421 | $400 | 53.1 | 155 | 7.53 |  | 14 Melmore Pl, Auckland, Auckland 0632 |
| 337 | $400 | 52.4 | 161 | 7.63 |  | 1/2 Harlston Rd, Mount Albert, Auckland 1025 |
| 470 | $550 | 71.8 | 237 | 7.66 |  | 177 Konini Road, Titirangi, Auckland 0604 |
| 115 | $385 | 48.1 | 138 | 8.00 |  | 18 Grandison Crescent, New Lynn, Auckland 0600 |
| 396 | $520 | 64.0 | 256 | 8.13 |  | 28 Allum Street, Kohimarama, Auckland 1071 |
| 390 | $490 | 60.1 | 163 | 8.15 |  | 30 Bicknell Road, Favona, Auckland 2024 |
| 551 | $550 | 67.4 | 244 | 8.16 |  | 3 Portland Park Rd, Silverdale 0932 |
| 452 | $590 | 71.4 | 262 | 8.26 |  | 37 McMillan Place, Mellons Bay, Auckland 2014 |
| 460 | $450 | 54.4 | 153 | 8.27 |  | 68 Deep Creek Road, Torbay, Auckland 0630 |
| 549 | $400 | 48.2 | 116 | 8.30 |  | 34B Selwyn Crescent, Forrest Hill, Auckland 0620 |
| 548 | $430 | 51.5 | 145 | 8.35 |  | 830 beach rd, browns bay |
| 425 | $400 | 47.2 | 120 | 8.47 |  | 1B Miller Road, Māngere Bridge, Auckland 2022 |
| 340 | $450 | 53.1 | 149 | 8.47 |  | 71B Caronia Crescent, Lynfield, Auckland 1042 |
| 365 | $450 | 52.9 | 142 | 8.51 |  | 67C Asquith Avenue, Mount Albert, Auckland 1025 |
| 349 | $500 | 58.3 | 182 | 8.58 |  | 11 Peet Ave, Royal Oak, Auckland 1023 |
| 347 | $400 | 46.6 | 129 | 8.58 |  | 16D Eaglehurst Road, Ellerslie, Auckland 1060 |
| 255 | $400 | 46.4 | 127 | 8.62 |  | 41 Hiwihau Place, Glenfield, Auckland 0629 |
| 489 | $500 | 57.4 | 162 | 8.71 |  | 38A Bayfield Rd, Auckland, Auckland 1011 |
| 493 | $540 | 58.0 | 156 | 9.31 |  | 42 Rambler Crescent, Beach Haven, Auckland 0626 |
| 456 | $500 | 53.0 | 131 | 9.43 |  | 22 Bayside Avenue, Te Atatū Peninsula, Auckland 0610 |
| 507 | $590 | 62.0 | 189 | 9.52 |  | 8 Divich Avenue, Te Atatū South, Auckland 0610 |
| 448 | $700 | 72.9 | 199 | 9.60 |  | 23A Cathedral Pl, Parnell, Auckland 1052 |
| 609 | $700 | 71.6 | 286 | 9.78 |  | 1 Herne Bay Rd, Auckland, Auckland 1011 |
| 494 | $550 | 56.0 | 150 | 9.82 |  | 10 Drake Street, Howick, Auckland 2014 |
| 455 | $480 | 48.6 | 119 | 9.88 |  | 228 Hillsborough Road, Hillsborough, Auckland 1042 |
| 485 | $400 | 39.9 | 90 | 10.03 |  | 11A River Road, Te Atatū Peninsula, Auckland 0610 |
| 19 | $500 | 49.6 | 150 | 10.08 |  | 9 Burgess Road |
| 424 | $850 | 83.1 | 285 | 10.23 |  | 164 Coronation Road, Māngere Bridge, Auckland 2022 |
| 525 | $560 | 49.3 | 145 | 11.36 |  | 32B Jefferson Street, Glendowie, Auckland 1071 |
| 509 | $550 | 48.3 | 136 | 11.39 |  | 24 Auld Street, Torbay, Auckland 0630 |
| 405 | $560 | 48.1 | 112 | 11.64 |  | 85 Beresford Street, Bayswater, Auckland 0622 |
| 510 | $550 | 45.8 | 118 | 12.01 |  | 94A Blockhouse Bay Road, Avondale, Auckland 1026 |
| 398 | $580 | 47.4 | 119 | 12.24 |  | 14A Seacombe Road, Point Chevalier, Auckland 1022 |
| 514 | $600 | 44.0 | 102 | 13.64 |  | 5 Arkley Avenue, Farm Cove, Auckland 2012 |
| 307 | $620 | 43.6 | 119 | 14.22 | two dwellings | 26 Old Mill Road, Grey Lynn, Auckland 1021 |
| 453 | $560 | 35.0 | 76 | 16.00 |  | 49 Sarsfield St, Herne Bay, Auckland 1011 |
| 368 | $435 | 25.4 | 40 | 17.13 |  | 59 Linwood Avenue, Mount Albert, Auckland 1025 |
| 475 | $550 | 31.8 | 63 | 17.30 |  | 209 Eskdale Rd, Birkenhead, Auckland 0626 |

## Roof treatment: price vs footprint (sorted by $/m2)

| Job | Price | Footprint m2 | $/m2 | Note | Address |
|---|---|---|---|---|---|
| 327 | $180 | 235 | 0.77 |  | 11 Ponga Street, Hobsonville, Auckland 0616 |
| 336 | $115 | 150 | 0.77 |  | 9 Montclair Rise, Browns Bay, Auckland 0630 |
| 316 | $300 | 345 | 0.87 |  | 9 Glen Atkinson Street, St Heliers, Auckland 1071 |
| 329 | $150 | 164 | 0.91 |  | 440 Mount Albert Road, Mount Roskill, Auckland 1041 |
| 275 | $250 | 242 | 1.03 |  | 10 Mount Hobson Lane, Remuera, Auckland 1050 |
| 463 | $300 | 284 | 1.06 |  | 30B Auckland Road, St Heliers, Auckland 1071 |
| 504 | $300 | 246 | 1.22 |  | 172 Kyle Road, Greenhithe, Auckland 0632 |
| 426 | $345 | 265 | 1.30 |  | 11 Oak Manor Drive, Albany, Auckland 0632 |
| 315 | $350 | 245 | 1.43 |  | 18 Cleveland Road, Parnell, Auckland 1052 |
| 307 | $170 | 119 | 1.43 | back house only | 26 Old Mill Road, Grey Lynn, Auckland 1021 |
| 448 | $300 | 199 | 1.51 |  | 23A Cathedral Pl, Parnell, Auckland 1052 |
| 115 | $219 | 138 | 1.58 |  | 18 Grandison Crescent, New Lynn, Auckland 0600 |
| 359 | $320 | 197 | 1.62 |  | 3 Wellgarth St, Sandringham, Auckland 1025 |
| 390 | $290 | 163 | 1.78 |  | 30 Bicknell Road, Favona, Auckland 2024 |
| 489 | $290 | 162 | 1.79 | after $40 discount | 38A Bayfield Rd, Auckland, Auckland 1011 |
| 403 | $400 | 213 | 1.88 |  | 6 Raetihi Cres, Mount Albert, Auckland 1025 |
| 424 | $540 | 285 | 1.89 |  | 164 Coronation Road, Māngere Bridge, Auckland 2022 |
| 375 | $300 | 154 | 1.94 |  | 26A Exmouth Road, Northcote, Auckland 0627 |
| 496 | $490 | 242 | 2.03 | house only; garage +150 | 6 Sylvan Avenue East, Mount Eden, Auckland 1024 |
| 401 | $275 | 135 | 2.03 |  | 159 Avondale Road, Avondale, Auckland 1026 |
| 384 | $300 | 144 | 2.08 |  | 9 Douglas Road, Mount Eden, Auckland 1024 |
| 368 | $90 | 40 | 2.23 | garage roof only | 59 Linwood Avenue, Mount Albert, Auckland 1025 |
| 500 | $380 | 151 | 2.51 |  | 70 Canal Road, Avondale, Auckland 1026 |
| 455 | $300 | 119 | 2.52 |  | 228 Hillsborough Road, Hillsborough, Auckland 1042 |
| 514 | $380 | 102 | 3.72 |  | 5 Arkley Avenue, Farm Cove, Auckland 2012 |

## Other services (flat prices, no area measured)

| Job | Service | Price | Note | Address |
|---|---|---|---|---|
| 395 | deck | $110 |  | 5 Miller Road, Māngere Bridge, Auckland 2022 |
| 336 | deck | $120 |  | 9 Montclair Rise, Browns Bay, Auckland 0630 |
| 337 | deck | $120 |  | 1/2 Harlston Rd, Mount Albert, Auckland 1025 |
| 389 | deck | $120 |  | 1/29 Prospect Terrace, Milford, Auckland 0620 |
| 463 | deck | $130 |  | 30B Auckland Road, St Heliers, Auckland 1071 |
| 255 | deck | $170 |  | 41 Hiwihau Place, Glenfield, Auckland 0629 |
| 296 | deck | $180 |  | 94 Lauderdale Road, Birkdale, Auckland 0626 |
| 475 | deck | $190 |  | 209 Eskdale Rd, Birkenhead, Auckland 0626 |
| 375 | deck | $200 |  | 26A Exmouth Road, Northcote, Auckland 0627 |
| 431 | deck | $270 |  | 42A Park Rise, Campbells Bay, Auckland 0630 |
| 452 | deck | $350 |  | 37 McMillan Place, Mellons Bay, Auckland 2014 |
| 277 | deck | $400 |  | 165 Austin Road, Dairy Flat 0794 |
| 519 | deck | $580 |  | 2 Penrhyn Road, Mount Eden, Auckland 1024 |
| 533 | driveway | $145 | after gate only | 1 Norwood Road, Bayswater, Auckland 0622 |
| 390 | driveway | $150 |  | 30 Bicknell Road, Favona, Auckland 2024 |
| 327 | driveway | $180 |  | 11 Ponga Street, Hobsonville, Auckland 0616 |
| 551 | driveway | $190 | spray | 3 Portland Park Rd, Silverdale 0932 |
| 275 | driveway | $240 |  | 10 Mount Hobson Lane, Remuera, Auckland 1050 |
| 336 | driveway | $300 |  | 9 Montclair Rise, Browns Bay, Auckland 0630 |
| 456 | driveway | $300 |  | 22 Bayside Avenue, Te Atatū Peninsula, Auckland 0610 |
| 296 | driveway | $350 |  | 94 Lauderdale Road, Birkdale, Auckland 0626 |
| 384 | driveway | $390 |  | 9 Douglas Road, Mount Eden, Auckland 1024 |
| 316 | driveway | $400 |  | 9 Glen Atkinson Street, St Heliers, Auckland 1071 |
| 391 | driveway | $600 |  | 25 Glen Road, Stanley Point, Auckland 0624 |
| 336 | fence | $90 |  | 9 Montclair Rise, Browns Bay, Auckland 0630 |
| 255 | fence | $100 |  | 41 Hiwihau Place, Glenfield, Auckland 0629 |
| 115 | fence | $150 |  | 18 Grandison Crescent, New Lynn, Auckland 0600 |
| 375 | fence | $150 |  | 26A Exmouth Road, Northcote, Auckland 0627 |
| 509 | fence | $230 |  | 24 Auld Street, Torbay, Auckland 0630 |
| 431 | fence | $290 |  | 42A Park Rise, Campbells Bay, Auckland 0630 |
| 115 | gutter | $67 |  | 18 Grandison Crescent, New Lynn, Auckland 0600 |
| 478 | gutter | $90 |  | 18 hugh green drive |
| 307 | gutter | $100 |  | 26 Old Mill Road, Grey Lynn, Auckland 1021 |
| 426 | gutter | $115 |  | 11 Oak Manor Drive, Albany, Auckland 0632 |
| 380 | gutter | $120 |  | 6 Tainui Road, Devonport, Auckland 0624 |
| 350 | gutter | $150 |  | 40 Skipton Street, Māngere East, Auckland 2024 |
| 448 | gutter | $150 |  | 23A Cathedral Pl, Parnell, Auckland 1052 |
| 401 | gutter | $190 |  | 159 Avondale Road, Avondale, Auckland 1026 |
| 485 | gutter | $190 |  | 11A River Road, Te Atatū Peninsula, Auckland 0610 |
| 277 | gutter | $205 |  | 165 Austin Road, Dairy Flat 0794 |
| 315 | gutter | $210 |  | 18 Cleveland Road, Parnell, Auckland 1052 |
| 395 | windows | $130 |  | 5 Miller Road, Māngere Bridge, Auckland 2022 |
| 171 | windows | $140 |  | 15A Greenhithe Road, Greenhithe, Auckland 0632 |
| 384 | windows | $140 |  | 9 Douglas Road, Mount Eden, Auckland 1024 |
| 610 | windows | $140 |  | 9 Quiet Street, Te Atatū South, Auckland 0610, New Zealand |
| 431 | windows | $150 |  | 42A Park Rise, Campbells Bay, Auckland 0630 |
| 533 | windows | $176 |  | 1 Norwood Road, Bayswater, Auckland 0622 |
| 115 | windows | $179 |  | 18 Grandison Crescent, New Lynn, Auckland 0600 |
| 339 | windows | $180 |  | 50 Fearon Avenue, Mount Roskill, Auckland 1041 |
| 455 | windows | $180 |  | 228 Hillsborough Road, Hillsborough, Auckland 1042 |
| 460 | windows | $180 |  | 68 Deep Creek Road, Torbay, Auckland 0630 |
| 323 | windows | $190 |  | 90A Richardson Road, Mount Albert, Auckland 1025 |
| 336 | windows | $200 |  | 9 Montclair Rise, Browns Bay, Auckland 0630 |
| 509 | windows | $200 |  | 24 Auld Street, Torbay, Auckland 0630 |
| 519 | windows | $200 |  | 2 Penrhyn Road, Mount Eden, Auckland 1024 |
| 453 | windows | $220 |  | 49 Sarsfield St, Herne Bay, Auckland 1011 |
| 613 | windows | $230 |  | 23 Rama Rd, Auckland, Auckland 1022 |
| 375 | windows | $240 |  | 26A Exmouth Road, Northcote, Auckland 0627 |
| 396 | windows | $240 |  | 28 Allum Street, Kohimarama, Auckland 1071 |
| 515 | windows | $250 |  | 16 Karengo Street, Long Bay, Auckland 0630 |
| 520 | windows | $250 |  | 38 Hepburn Street, Freemans Bay, Auckland 1011 |
| 452 | windows | $260 |  | 37 McMillan Place, Mellons Bay, Auckland 2014 |
| 19 | windows | $300 |  | 9 Burgess Road |
| 391 | windows | $515 | both sides | 25 Glen Road, Stanley Point, Auckland 0624 |

## Caveats

- OSM outlines can merge garages or neighbouring units; nearest-building
  matching can pick the wrong building on cross-lease sections.
- Perimeter is the outline perimeter, not the washable wall length; attached
  garages and shared walls are counted.
- 23 roof-treatment lines, 11 driveway lines: small samples.
- No live pricing_config was loaded; comparisons are against engine defaults.
