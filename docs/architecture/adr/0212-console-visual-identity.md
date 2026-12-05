# ADR-0212: Console visual identity

- **Status:** Superseded by ADR-0213 (tokens, fonts, styling)
- **Date:** 2026-12-04
- **Supersedes:** ADR-0211 decisions 1 to 3 (tokens, fonts, signature styling); decision 4
  (`Paged`) stands
- **Source:** `docs/design/console-paper/README.md` (removed 2026-12-05; see git history) (founder approval 2026-12-04, keeping the
  sidebar), chosen from seven directions in `docs/design/hallmark-options/`

## Context

The founder rejected Holding Pattern's plum-and-lime look and a first Hallmark proposal (Cobalt),
and chose Hallmark's Console theme: warm paper in light, graphite in dark, two colours that each
mean one thing.

## Decision

1. `globals.css` tokens take Console values in oklch: light is the `paper` colourway, dark the
   `graphite` one, still following the system setting. Radius 10 px on surfaces, 6 px on controls,
   4 px on chips. No resting shadows.
2. Colour has two meanings: amber (`--primary`, `--person`) is a person and the one primary
   action; blue (`--agent`, `--info`) is a value the system wrote or an agent. Green and red are
   status only. New tokens: `--person`, `--person-soft`, `--success-soft`, `--info-soft`,
   `--destructive-soft`, `--border-strong`, `--scrim`.
3. Fonts through `next/font/google` (SIL OFL 1.1): Host Grotesk 400/500 for everything people
   read, Atkinson Hyperlegible Mono 400/500 for ids, revisions, digests, times and counts. No
   weight above 500; no tracked capitals on labels.
4. Links are ink with a quiet underline that turns amber on hover, not primary-coloured text.
5. Approval record: the pending queue sits beside the record at 960 px and wider; a promotion's
   head is the action with the revision set large in mono; request, decisions and outcome read as
   one Trail. The left sidebar is kept.

## Consequences

- Visual only; no data, authorization or API behaviour changes. The approval record makes one
  extra read (the approval list) and still renders when it fails.
- Contrast: every text pair computed ≥ 4.5:1 and control borders ≥ 3:1 in both modes
  (`docs/design/console-paper/README.md` (removed 2026-12-05; see git history)); verified with axe in the visual tour.
