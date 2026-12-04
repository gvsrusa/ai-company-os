# Holding Pattern, implemented (ADR-0211) — evidence 2026-12-03

Running app (`next build` + `next start`, Rust API, local Postgres/Keycloak), real e2e data.

- `*-{dark,light}-{375,768,1440}.jpg`: home, approvals list, an approval request
  (`approvals-record-*`) and an agent run (`run-record-*`), from
  `VISUAL_TOUR=1 TOUR_TENANT=<id> pnpm test:e2e visual-tour` (`tests/e2e/visual-tour.spec.ts`).
- `tour-report.json`: that tour over 29 screens × 3 widths × 2 schemes = 174 renders;
  axe-core (WCAG 2.0/2.1/2.2 A+AA) 0 violations; no sideways scroll at any render.
- `approvals-paged-*.png`, `approvals-filter-empty.png`: `Paged` driven through the UI with the
  page size temporarily set to 2 (a throwaway spec, removed): 1–2 of 4 → Next by keyboard → 3–4
  of 4 (Next disabled) → Previous → filter "refund" 1–1 of 1 → no match shows "Nothing matches
  this filter."; axe 0 violations. The size was reset to 20 afterwards.

- `request-pending-*`, `company-waiting-*`, `home-waiting-*`, `approvals-waiting-*` (3 widths ×
  2 schemes): a pending request Alice can decide (clearance panel) and "Waiting for you" strip
  rows, from a throwaway spec seeding 3 real promotion requests through the API (removed after).
  axe 0 violations, no sideways scroll on all 24 renders. The same spec, with page size 2:
  Next pressed by keyboard to the last page keeps focus (`aria-disabled`, not `disabled`); a
  filter with no match reads "No matches among 3" with both buttons disabled
  (`pager-no-match-dark-1440.jpg`).
- Fixes after the independent UX audit: pager focus loss; state-bay corner clipping; solid
  border-colour block in an unfilled strip row; strip radius 16→12 px; strip border colour;
  strip named via `role=group`; forced-colors outline on the state bay; duplicate "Queued" on
  the run head; "No matches among N" status text.

Full e2e suite on this change: 13 passed, 3 skipped, 4 failed. The same 4 fail identically with
the web changes stashed (operations page "Not found", worker pool create, member admin view,
incidents reliability), so they predate this change.

Not checked: VoiceOver walkthrough; 200% zoom in the app (checked on the mockups);
`prefers-contrast: more` rendering.
