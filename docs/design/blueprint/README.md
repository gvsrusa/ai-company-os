# Redesign: Blueprint (the company as a drawing set)

Status: REJECTED by the founder 2026-12-05 ("same layouts, new paint; too boxy and heavy; colour, mood, type and density wrong"). Superseded by direction A, Panes (`docs/design/v6/`). Kept as a record.

## Why another redesign

Four identities in two weeks (Ledger, Holding Pattern, Cobalt, Console) changed colour and type
but not what a screen _is_. The product's own nouns are revisions, evidence, verification,
registers of work and owners: the vocabulary of an engineering drawing set. Blueprint makes that
the structure, not a skin.

| Drawing set                                                | AI Company OS                                                                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Sheet with a title block (title, number, revision, status) | Every record page opens on a title block: title, the revision set large, facts as ruled cells, actions in their own cell |
| Register (drawing list, schedule)                          | Every list and section: a keylined sheet, head on the band over a heavy rule                                             |
| Revision table                                             | The record's trail (already one timeline on the approval record)                                                         |
| Issue status stamp                                         | Status chip: square keyline; _waiting on a person_ is the one ink-filled chip                                            |
| Drawing grid                                               | Only under a drawing of real data (the dependency graph), never as wallpaper                                             |
| Sheet index                                                | The sidebar: the set's index on the band, the current sheet is the ink-filled row                                        |

## System (Hallmark Blueprint, dealt 2/3)

- **Sheets:** light is _whiteprint_ (Prussian ink `oklch(35% .105 256)` on white
  `oklch(97.5% .006 240)`); dark is _cyanotype_ (white line `oklch(97% .012 240)` on Prussian
  `oklch(33% .1 257)`). System preference picks one.
- **The line is the signal:** ink keylines (1px) around sheets, a 2px heavy rule under register
  heads and the sidebar edge, hairlines (`--border`) between rows. Square corners everywhere. No
  shadows, no filled cards, no blur.
- **One colour:** the primary action, the focus ring, the current sheet and the _waiting on you_
  chip are ink. Values the system wrote (ids, revisions, digests) are ink in IBM Plex Mono.
  Green and red mark outcomes only, each with a word and an icon.
- **Type:** Chakra Petch 600 for page and section heads (section heads in capitals, untracked);
  IBM Plex Sans 400/500 for everything read; IBM Plex Mono for system values.

## Waivers (Hallmark)

- _Lowercase h1_ (theme: "never a lowercase h1"): page titles are user-written task, objective
  and project titles up to 200 characters; capitals cut their legibility. Section heads (h2)
  keep capitals.
- _Second colour on the cyanotype_ (theme): outcome green and failure red stay, as status only,
  always with text and an icon (WCAG 1.4.1).

## Contrast (computed, oklch → sRGB)

| Pair                             | Light     | Dark                |
| -------------------------------- | --------- | ------------------- |
| Ink on sheet                     | 10.6      | 11.3                |
| Muted text on sheet / band       | 5.6 / 5.0 | 7.6 / 9.5 (sidebar) |
| Field border on surface (1.4.11) | 4.2       | 4.7                 |
| Success / failure text on sheet  | 6.3 / 6.1 | 8.5 / 6.7           |
| Primary text on primary          | 10.6      | 11.3                |

## Screens

Every route keeps its data, actions, links and test hooks (Hallmark redesign, full depth). The
recomposition rule per screen: title block first (what it is, its revision, its state, its one
action), then the registers in the order a person acts on them. Evidence:
`docs/design/blueprint-implemented/` from the visual tour.
