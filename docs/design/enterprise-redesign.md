# Enterprise redesign — system pass

Status: DRAFT (approval gates waived by founder on 2026-11-28: "redesign everything … dont ask
approvals"; iterated by agent with independent critique from Codex and `ux-auditor`)
Owner: founder (approval), engineering (draft)
Platform: web
Last reviewed: 2026-11-28

Builds on `enterprise-ui.md` (Ledger, APPROVED) and ADR-0049. Same tokens and components; this
pass changes hierarchy, density and emphasis so the screens read as an operator console rather
than a template. Evidence: rendered sweep of 39 routes (1440 light, 375 dark) and two critiques
(Claude, Codex with screenshots) on 2026-11-28.

## Problems

1. Containers outrank decisions: framed pill tabs, 57 px panel headers, 32–36 px titles and an
   icon tile push the content down; a tab named "Employees" sits above a panel named "Employees".
2. Every entity link in a table is bold, coloured and underlined, so rows are noisy.
3. Status colour is overused: "Active", "Proposed" and "Draft" share the colours of verified
   outcomes, so five green checks on a page say nothing.
4. The sidebar carries text that is not navigation ("None waiting", the current project name).
5. Mobile repeats the location twice before the content.

## Decisions (system)

| Element                              | Before                                                 | After                                                                                                                                                                                                                     |
| ------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Page title                           | clamp(24–32 px) bold, icon tile, bottom rule           | 24 px / 600, tracking-tight; no icon tile; no rule; metadata 13 px muted, status first                                                                                                                                    |
| Tabs                                 | rounded tray, pill current tab                         | underline tabs: 40 px, 14 px/500, current = 2 px primary underline + foreground; counts as muted numerals, zero hidden                                                                                                    |
| Panel (Section)                      | rounded-xl ring, 57 px header, 18 px title, count chip | 1 px border, rounded-lg, no shadow; 44 px header, 14 px/600 title, count as muted numeral                                                                                                                                 |
| Table                                | 40 px head, p-2 cells                                  | 32 px head on muted band, 12 px/500 labels; 40 px rows, px-3, first/last px-4                                                                                                                                             |
| Entity links in tables and row lists | bold, primary, underlined                              | 14 px/500 foreground, underline on hover/focus; prose links keep underline                                                                                                                                                |
| Status                               | green for active/ready/proposed                        | neutral for lifecycle states (active, draft, proposed, archived, cancelled); blue running; amber waiting/blocked/pending; red failed/rejected; green only for outcomes (succeeded, approved, accepted, verified, healthy) |
| Sidebar                              | "None waiting", project name at right                  | count badge only when > 0; current page tint only                                                                                                                                                                         |

Spacing steps: 4 / 8 / 12 / 16 / 24 / 32 px. Header to content 24 px; section gap 20–24 px.

## States, accessibility

Unchanged behaviour: loading, empty, error, conflict, permission and destructive states keep
their existing components. Focus rings, 44 px targets below 1024 px, 4.5:1 text contrast and
non-colour status cues (icon + word) are kept. Entity links in table cells are identified by
position and hover/focus underline; links inside sentences stay underlined (WCAG 1.4.1).

## Iterations

Six rounds on 2026-11-28, each: full rendered sweep → independent critique (Codex with
screenshots; `ux-auditor`) → fixes. Rounds 1–2 shared system (tabs, panels, titles, tables,
status, links, rail, mobile crumbs, notices); 3–4 per-screen hierarchy (cause-first banners,
phone tables, row actions, metadata order, empty states, decision panels, form controls);
5–6 gate fixes (fact-list cascade, 44 px link-buttons, tab affordance, panel alignment).

## Acceptance criteria

- [x] Sweep of all routes at 1440 light and 375 dark: axe 0 violations, no horizontal scroll
      (39 routes × 2, round 6)
- [x] Independent critique (Codex + ux-auditor) finds no P0/P1 visual issues (Codex gate PASS
      round 5; ux-auditor gate PASS round 6, including 768 px)
- [x] e2e suites that do not need a model pass (10/10)
- [ ] Human approval recorded (waived; see Status)
