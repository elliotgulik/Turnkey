# System audit — 11 December 2026

Local release branch audit; no deployment or live customer writes.

## Confirmed fixes
- Editing a custom service now replaces its price snapshot as well as its fixed price. ServiceM8 no longer receives an older snapshot from that edit.
- Every selected service requires a name before prices can be saved or transferred. A blank name can no longer silently omit a priced row.
- Quote totals, saved line prices, copied details and generated message prices round each service consistently to cents.

## Verification
- Full `npm test` suite passed (frontend/database/browser tests and backend tests).
- Additional desktop (1280px) and mobile (390px) browser checks passed for custom-price edits, cent rounding, blank-name validation and doorstep save/recovery.
- Static production build passed: 105 assets.
- Repaired stale test harness assumptions: browser window context, marketing route extraction, the renamed driveway service and intentional removal of quantities from customer-facing quotes.

Coverage includes account/business isolation, sign-in, shared lead assignment, pricing, calendar navigation/storage, leads and integrations, follow-ups, notifications, employee checklists, ServiceM8 transfers and retry guards. Automated fixtures are not proof of live third-party delivery.

## Release limitations
- These changes and the previous ServiceM8 field/badge improvements remain local until a push is approved.
- Actual ServiceM8 contact conflicts, badge permissions and a real quote transfer still need live verification after deployment. Ambiguous contact matches remain blocked rather than overwriting unrelated contacts.
- No production backfill, customer email, quote send, job creation or live billing action was performed.
