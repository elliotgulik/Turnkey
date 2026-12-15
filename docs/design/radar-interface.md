# Radar AI interface

Scope: ai-dashboard.js/css, its navigation label and browser-only data loading. Operate mode. Audience: Nova's owners reviewing leads between jobs, often on a phone outdoors. Preserve routes, approvals, action confirmations, pricing, training, safety controls and staff tools. Existing TurnKey navy/teal visual contract remains authoritative.

## Direction contract

**THESIS:** A calm work queue: show the next useful action before system internals.

**OWN-WORLD:** TurnKey navy text, teal selected navigation and primary actions, white ruled surfaces on the existing cool ground. Barlow type, consistent 44px controls, no decorative dashboard machinery.

**STORY:** The owner sees what needs review, opens an enquiry or quote check, and finds configuration and diagnostics on demand. Draft and stopped states stay explicit.

**FIRST VIEWPORT:** Compact Radar mark and TurnKey Radar AI title, one-line explanation, quiet refresh and visible stop control. Four daily tabs, More for four secondary tools. Review summary followed by four key figures and expandable supporting statistics/automations. No technical wall of text.

**FORM:** Existing product shell, simplified work queue; seed: none (unavailable). User pinned: “clean and simple while maintaining functionality”. Signature interaction: switching back restores the live panel and unfinished form, with background refresh that never replaces edits.

**FINISH:** "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"

Loading: memory-only cache scoped to user, business and session version; concurrent request deduplication; limited background warming; visible freshness/error/retry state; invalidation after successful changes; reset on sign-out. No customer data in persistent browser storage. No mutation prefetching.
