# Duet AI: storey detection

A whole-house storey count is not enough for Auckland's split-level houses and
sloping sites. `backend/src/ai/storeys.js` records, per property:

- classification: `single_storey`, `two_storey`, `three_plus`, `split_level`, `unknown`
- storeys visible on each assessed elevation (front, rear, left, right)
- maximum exposed levels and an approximate cleaning-height range
- elevated or difficult-access sections
- sides never seen
- every piece of evidence with source, provider, date and confidence

## Evidence hierarchy

1. **staff_verified**: crew close-out or an owner correction for this address.
2. **structured**: OpenStreetMap `building:levels` (sparse in Auckland); LINZ
   LiDAR height is kept as a weak bound only, never a floor count.
3. **imagery**: two or more distinct ground-level panoramas (a recrop of the
   same panorama is not independent), each read for window rows and floor
   divisions, garage-under-house, exposed basements and slope. Roof ridges and
   gables are not floors. The rear is never assumed to match the front.
4. **customer**: the customer's answer and photos, saved as `customer_reported`.

Unknown stays unknown. Nothing defaults to single storey. When storeys are
unknown or a side is unseen and a storey-priced service is requested (house
wash, windows, gutters, spider treatment), the journey asks exactly:

> Is your house one or two storeys on every side, or does it have a lower level
> at the back? A photo of the rear and any elevated sides will help us quote
> accurately.

After two rounds without an answer the journey escalates to a person. A quote is
never priced with storeys unknown when the price depends on them; the engine
escalates instead (`journey.js`, "Duet does not assume single storey").
Materiality comes from the live pricing engine (`storeyPriceImpact`: the
rate-card change between one and two storeys for the requested lines).

Elliot's "quote on a labelled best guess" rule still applies to staff-triggered
one-call runs (`inputs.estimate` in the quote workflow); the automated lead path
asks first because the customer is already in a conversation.

## Imagery provider

`createStreetViewProvider` uses the Google Street View metadata and Static APIs
with `GOOGLE_MAPS_SERVER_KEY`. It probes seven points within ~40 m, dedupes by
pano id and distance, keeps up to three panoramas within 70 m, and records each
view's capture date. Each image is read once by `describeElevation` (Claude
vision, strict JSON schema: `house_visible`, `levels_visible`, `garage_under`,
`exposed_basement`, `slope`, `confidence`). The side facing the camera is
derived from the camera heading relative to the front heading when known,
otherwise it is recorded as the front.

Without the key the provider reports `available: false` and the assessment says
so; nothing is claimed to have run that did not. Google Earth 3D, floor counts
or window counts are not available through any API used here.

Resolving the right building (units, shared driveways, detached garages) relies
on the existing assessor's property match; an ambiguous match still escalates
before any storey read is trusted.

## Evaluation set

`ai_storey_labels` holds one row per address with `truth` (classification,
levels per side, maximum exposed levels, access notes), `truth_source`
(`crew_verified`, `staff_verified`, `customer_reported`), a deterministic
`split` (`development` / `holdout`, hashed from the address so a property never
moves) and `prediction`, Duet's belief before the correction, which a later
label never overwrites.

- `POST /api/ai/storeys/labels` (owner/manager) adds or corrects a label.
- `POST /api/ai/storeys/jobs/:jobId/correction` is the crew close-out: the
  post-job checklist has a "Storeys you saw on site" block (levels per side,
  difficult-access tick). It writes a crew-verified label, a staff-verified
  `ai_property_attributes` row for future quotes at the address and marks the
  property cache verified.
- `POST /api/ai/storeys/evaluate` scores the development split (`{"split":
  "holdout", "confirm": "HOLDOUT"}` for the final check). `storeyEval.js`
  reports classification accuracy among firm predictions, how often it asked,
  underestimate rate of maximum exposed levels, accuracy by property type,
  price impact of mistakes, and a calibration table by evidence basis. The
  verdict is `demonstrated` only with at least 20 firm predictions, 95 %
  accuracy and at most 2 % underestimates; below that it says
  `not_demonstrated`.

### Current demonstrated accuracy

None. Nova's ServiceM8 history has no independent storey labels (only Duet's own
four jobs mention storeys), so the set starts empty. One staff-verified label is
known from this session and should be added once the tables exist:

```sql
insert into public.ai_storey_labels (business_id, address, property_type, split, truth, truth_source, verified_at, prediction, notes)
values ('<business id>', '106 Nelson Street, Howick', 'two_storey', 'development',
  '{"classification":"two_storey","maxExposedLevels":2,"elevations":{}}', 'staff_verified', now(),
  '{"classification":"single_storey","maxExposedLevels":1,"basis":"google_earth_visual"}',
  'Elliot, 13 Dec 2026: two storey. Duet had predicted single storey from an oblique aerial read.');
```

That one case is an error, which is why the automated path asks rather than
trusts a single-view read. Accuracy will be reported from the evaluation route
as crew corrections accumulate; until the verdict is `demonstrated`, Duet does
not claim storey detection accuracy and does not promise to detect parts of a
house no imagery shows.
