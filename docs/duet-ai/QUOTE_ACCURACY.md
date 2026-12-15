# Duet property quoting: evidence before automation

Duet should quote the confirmed scope using the business's current owner-calibrated size/effort rates (or unit-compatible rate card). It should ask a short, targeted question when an answer can resolve a material uncertainty. It should draft for staff review when evidence remains incomplete. This change does not enable autonomous sending or alter accepted quotes.

## Assessment order

1. **Identify the exact dwelling.** Resolve unit/suffix, address and map pin. Prefer the outline containing that pin over a larger neighbouring roof. Confirm detached garages, sleepouts and other buildings are in scope. A nearby outline is not proof of the customer's dwelling.
2. **Record the geometry and its source.** Keep outline provider, capture date, selected building, geometry and quantities. LINZ outlines describe the roof in plan view, not floor area or wall surface. Roof outlines generally include eaves. Derived wall area, gutter length and pitched roof area need their own assumptions. A roof footprint must not be substituted for a surface-area rate without checking the rate's measurement basis. Existing numeric uncertainty allowances are engineering assumptions, not demonstrated prediction accuracy.
3. **Establish exposed levels on each elevation.** Front, rear, left and right can differ on Auckland slopes. Use staff verification or explicit customer confirmation, supported by current photos where possible. Street View can support visible elevations; several crops of the same panorama do not verify the rear. LiDAR roof height includes roof pitch and terrain and is supporting evidence, not a reliable floor count by itself. One staff-verified front elevation does not verify the whole house. Ask about lower rear levels and difficult access; escalate when the answer still leaves material doubt.
4. **Measure the requested service.** House wash uses the configured perimeter-and-storeys rate; roof treatment uses derived pitched roof area; driveway and deck use confirmed surface area; fence uses length and one/two faces; windows use individual panes, with access confirmed. The recent owner-calibrated window perimeter rate is only valid for explicitly perimeter-based quantities; pane counts use the pane rate card. Ask for missing pane counts and fence faces. Do not price an entire parcel as paving or infer windows from the roof.
5. **Calculate deterministically.** Use the shared pricing and cost engines, current rates, configured access premium, fence faces, package discounts, travel, chemicals, labour and margin floor. Keep training price targets excluding GST; ServiceM8 `jobmaterial.price` is already excluding tax. Round customer totals upwards and reconcile line totals, GST and margin after rounding. Preserve the owner's calibrated market price as a draft if it falls below the configured target-margin floor, flag the breach and require review rather than silently changing it.
6. **Show what needs review.** Preserve measurement status, missing precision, storey decision, pricing source and validation evidence with the internal quote. Correlated errors from the same outline must not shrink simply because the quote has several services. A guess is never cached as a measurement. Normal workflow asks for missing facts; `inputs.estimate: true` explicitly requests the existing labelled rough-estimate path.

## Learning from real work

Past lump sums are useful comparisons but do not establish a size-dependent rate. They cannot override a measured size/effort quote. Imported ServiceM8 quantities are not automatically verified measurements. Older imports without `features.priceBasis = "servicem8_price_ex_tax_v2"` are excluded from recommendations until checked/reimported: the previous importer divided an already ex-tax price by 1.15. Do not bulk multiply staff-corrected targets.

For every staff-reviewed training line, capture:

- service, quantity, explicit unit and `quantityVerified: true` after the actual scope has been checked;
- storeys/exposed levels, access category and fence faces where relevant;
- a stable `siteKey` for the property (all repeat visits grouped together; grouping all a customer's sites together is conservative);
- actual agreed ex-GST price, date, discount/underquote flags and reason for an override;
- real crew check-in/out and actual crew size for duration training, separate from scheduled booking lengths;
- permission to train: set `features.trainingPermitted: false` for source-restricted measurements. Do not turn a manual imagery estimate into verified ground truth.

Use the existing authenticated `PATCH /api/ai/ml/records/:id` correction route for reviewed features and targets. Verify tax basis against the original ServiceM8 line before tagging legacy data as corrected. New importer records carry the correct tax-basis tag but retain `quantityVerified: false`.

The selector requires at least **8 separate verified training properties and 8 later, separate evaluation properties**, with the same service, units, storeys/access and fence faces. Training observations must predate the first evaluation observation. The learned model must improve median absolute percentage error by at least 10% over today's unit-compatible effort/rate-card baseline and have evaluation p90 error no greater than 20%. Predictions outside the measured training size range fall back to the calibrated baseline. These are initial engineering gates, not a guarantee that 16 properties are sufficient for unattended quoting.

`GET /api/ai/quote/accuracy` (owner/manager authenticated) reports available labels and missing fields by service. Counts are not accuracy scores. Each recommendation separately reports validation results and which pricing source it selected. Learned estimates stay medium confidence; the model's evaluation prices are human decisions, not proof of profit or physical measurement accuracy.

Keep draft mode while collecting reviewed examples. Track held-out price error, measured quantity error, duration error, margin achieved, how often questions/review are required and serious underquotes. Review separate cohorts for one-level, two-level, split-level, roof complexity and difficult access. A small aggregate error can hide a bad split-level cohort. Enable autonomous sending only through the existing live-action controls after reviewing those results.

## Instruction for Claude Duet

> For each Nova quote, identify the exact property and service scope first. Use sourced measurements and exposed levels per elevation. Ask only the unresolved questions that affect price, time or access. Count window panes and fence faces explicitly. Calculate with Nova's current shared pricing/cost engines and target-margin floor. Preserve the recent owner-calibrated effort prices, use dimensionally compatible rates and flag below-margin drafts for review. Use historical lump sums as references; use a learned size model only when its independent property validation passes. Never invent measurements or report an engineering confidence allowance as demonstrated accuracy. Save a draft with evidence, assumptions, price basis and review reasons. Learn from staff-verified quantities, agreed prices and actual crew times. Respect source restrictions and existing automation/send locks. Routine calculation requires no paid AI API.

## Primary references

- LINZ NZ Building Outlines: https://data.linz.govt.nz/layer/101290-nz-building-outlines/
- ServiceM8 job materials (price excluding tax): https://developer.servicem8.com/reference/getjobmaterials
- Google Street View metadata (capture date and panorama identity): https://developers.google.com/maps/documentation/streetview/metadata
- Independent group evaluation: https://scikit-learn.org/stable/modules/cross_validation.html#group-k-fold
