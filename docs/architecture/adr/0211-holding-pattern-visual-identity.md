# ADR-0211: Holding Pattern visual identity and client-side list pages

- **Status:** Accepted
- **Date:** 2026-12-03
- **Amends:** ADR-0049 (shadcn/ui on Base UI; foundation unchanged)
- **Source:** `docs/design/visual-identity.md` (removed 2026-12-05; see git history) (direction and visual approval, 2026-12-03)

## Context

The Ledger tokens (zinc, indigo, Inter) read as stock shadcn/ui. The founder chose a distinct
identity: the Flight Strip layout with the Holding Pattern palette and IBM Plex, in light and
dark. Several lists are returned whole by the API and rendered without pages.

## Decision

1. `globals.css` tokens take the Holding Pattern values (table in `DESIGN_SYSTEM.md`); a new
   `--agent` token marks agent-authored content. Radius 12 px. Dark still follows the system.
2. Fonts: IBM Plex Sans and IBM Plex Mono through `next/font/google` (self-hosted at build time,
   SIL OFL 1.1), replacing Inter.
3. Signature components: `Strip` (record facts as bays, state first) on the approval request and
   agent run; clearance edge on the decision panel; strip rows in "Waiting for you".
4. `Paged` (client component, React state + `useDeferredValue`) pages and filters lists the
   server rendered whole. API-paged lists keep server cursors (`ListPages`, ADR-0149). No API
   change.

## Consequences

- Visual only; no data, authorization or API behaviour changes.
- Contrast: all text pairs computed ≥4.5:1; control borders ≥3:1; verified with axe in the app.
- A list larger than one API response is still bounded by what the API returns.
- Test: `apps/web/src/components/page-of.test.ts`.
