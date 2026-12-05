# Redesign: Console (paper light, graphite dark)

Status: APPROVED by the founder 2026-12-04, with one change: keep the left sidebar (restyled), not top tabs.

Chosen from seven Hallmark directions (`docs/design/hallmark-options/index.html`) on 2026-12-04.
Replaces Holding Pattern (ADR-0211) once approved; needs a new ADR then. Supersedes the rejected
Cobalt proposal (its mockups were removed).

## System

- **Theme:** Hallmark Console. Light mode is its `paper` colourway (warm paper, ink
  oklch(19% 0.010 60)); dark mode is its `graphite` colourway. System preference picks one;
  `data-mode` overrides.
- **Type:** Host Grotesk 400/500 for everything a person reads; Atkinson Hyperlegible Mono for
  what the system wrote (ids, revisions, digests, times, counts). Mono never on a label, head or
  button.
- **Two meanings of colour:** amber = a person (requester, decider, "waiting for you", the one
  primary button); blue = a system value (a revision, a digest, a status code). Green and red only
  for status.
- **Surfaces:** hairline panels, 10px radius, three lightness steps, no shadows. Panels that sit
  together are one surface split by 1px rules.
- **Status:** a small tinted chip with text. Never a coloured border around a cell.

## Layout changes (approved)

1. **Sidebar kept** (founder decision): today's sidebar, restyled in Console tokens. The top tab
   row in the mockups is not built.
2. **Approval record opens beside the queue** at ≥ 960px: the approvals list stays on the left,
   the selected record on the right. Below 960px the queue hides and the record is full width.
3. **Record head:** the action as the title, the revision set large in mono under it.
4. **Trail:** request, decisions and execution merge into one timeline (previously three panels).

## Mockups

`mockups/{home,approvals,approval}.html` (`?mode=light` or `?mode=dark` to force a mode).
Screenshots: `mockups/shots/<screen>-<light|dark>-<375|768|1440>.png`, 18 renders, no sideways
scroll at any width. sloplint: 1 FAIL left, gate 19 on "Acme", the seeded company name in test
data, not copy.

## Copy changes in the mockups

- Approval title loses the duplicated id: `Promote 60f91d9bbaf7 (60f91d9bbaf7) to production`
  → `Promote to production` with the revision under it.
- `Owner · switch`, `Setting up coding · 2 of 11 steps done`: middle dots replaced by separate
  fields (Hallmark gate 63).
- Request reason, decisions and execution lines are reworded into trail entries
  (`Dave Alpha requested it: "Release with the retry fix"`).
