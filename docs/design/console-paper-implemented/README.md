# Console redesign: implementation evidence (2026-12-04)

Spec: `docs/design/console-paper/README.md` (APPROVED, sidebar kept). ADR-0212.

## Screens

`<screen>-<light|dark>-<375|768|1440>.jpg`: 26 screens, 156 renders from the visual tour
(`VISUAL_TOUR=1 pnpm test:e2e visual-tour`) against the running app with real API data. UUIDs
in file names are replaced with `x`. Each render passed axe with no violations and no sideways
scroll.

The approval record (pending and executed, both modes, 375/768/1440) was rendered with a
one-off spec, since removed: axe none, no sideways scroll; queue pane beside the record at
1440, hidden below 960 px.

## Checks

- `tsc --noEmit` clean; `pnpm test:unit` 2012 passed, 1 skipped.
- `pnpm test:e2e` (with the tour): 13 passed, 3 skipped, 4 failed. The same 4 fail on the
  pre-redesign baseline (a11y-keyboard NFR-006, admin-ui x2, ops-incidents); not caused here.
- ESLint: 10 errors, all pre-existing non-null assertions on untouched lines.
- sloplint `--kept` against `.hallmark/before.json`: links 561/562 (the one "missing" is the
  execute action, still present, reflowed over lines), fields 45/45, handlers 69/69. FAILs
  45 → 39; left: middle-dot meta copy (gate 63, 48 files), dashes in copy, one mask gradient.

## Not done

- Middle-dot meta strings in copy (gate 63): a copy change across 48 files, deferred.
- "Acme" is seed data, not copy.

## Independent audit (ux-auditor, 2026-12-04): pass with fixes

No critical issues. Fixed after it, then re-rendered (tour passes, axe clean):
- One amber primary per screen: in-panel setup actions (Home first deliverable, project coding
  setup) are now outline buttons.
- Values the system wrote (`Mono`: revisions, digests, ids) are blue mono; the deployment head
  is "Deployment to <env>" with the revision set large under it.
- Middle dots gone from "Owner · switch" and "Setting up coding · n of m steps done"; the
  mobile "Menu" label is ink, not amber.

Left open (minor): other middle-dot copy (gate 63), times/counts still in the sans face,
approvals table tight at 768, d-x verification panel holding four sub-sections, the 375 task
row's side-panel button sitting on its own line.
