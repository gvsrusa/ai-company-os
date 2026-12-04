# Visual identity — beyond stock shadcn

Status: APPROVED

Owner: founder (approval). Prepared 2026-12-03.

## Problem

The approved "Ledger" direction (`enterprise-ui.md`) is zinc greys, indigo `#4338ca` and Inter:
the stock shadcn/ui look. The founder wants an identity unique to AI Company OS. Foundation
stays shadcn/ui on Base UI (ADR-0049); only tokens, type and a few signature components change.

## Directions (rendered mockups: https://claude.ai/artifact/L2DrTqB5zJPLpswbxrEQKh)

Representative screen: approval request (`app/t/[tenantId]/approvals/[requestId]`), states
pending, approved, rejected, stale version, read-only; light and dark; desktop and phone.

### A. Minute Book (recommended)

Agent actions are resolutions in the company's minute book, carried when signed.

- Tokens light/dark: bg `#f7f4ee`/`#1a1814`, surface `#fffdf8`/`#23201b`, fg `#1c1917`/`#efe9dd`,
  muted `#5c554c`/`#b3aa9a`, border `#d9d2c5`/`#3d3830`, primary `#1e3a5f`/`#9db8e0`,
  accent `#8a6100`/`#d9a93a`, success `#2f6b3a`/`#7cc48a`, warning `#8a4b08`/`#e8a64a`,
  destructive `#a3221a`/`#f08a7e`.
- Type: Newsreader (titles only), Public Sans body 15 px, IBM Plex Mono for ids.
- Shape: 2 px radius, hairline rules, 44 px rows, shadows on overlays only.
- Signature: signature block — n of m lines bound to policy version; the viewer's blank line is
  the decision form. Stale version reads as "Superseded: you read v7, v8 is current".
- Layout: keeps the sidebar shell; record sections numbered §1 Target, §2 Evidence, §3 Origin.
- Cost: token swap, fonts, one component.

### B. Flight Strip

Air-traffic strips with fixed bays; the human gives clearance. Dark-first, route magenta
`#8f1a85`/`#f07ae6`, teal `#0b6b80`/`#5cc8e0` marks agent-authored content. Barlow, Barlow
Condensed labels, JetBrains Mono. Two columns: route evidence + sticky clearance panel. Risk:
density and condensed caps; medium migration.

### C. Traveler

Workshop job card stamped at each station. Hi-vis yellow primary `#f2c230` (dark border
required), violet `#5a3ec8` for agent work, Archivo + Martian Mono, 0 radius. Route rail
Requested → Evidence → Decision → Execution. Replaces the sidebar with a top bar. Risk: yellow vs
warning, focus ring contrast, highest migration.

## Recommendation

A. It turns the product's distinctive mechanism — version-bound human sign-off of agent actions —
into the visual identity, keeps accessibility margins (all text pairs ≥5:1, hand-computed) and
the approved shell. Borrow B's strip as a compact docket line for dense lists.

## Before approval

- Founder picks a direction (direction approval), then visual mockups at 375/768/1440 light and
  dark with an axe run (visual approval). Contrast values above are hand-computed; verify.
- Font licences: all listed fonts are on Google Fonts under OFL; confirm before adoption.
- No implementation until both approvals are recorded here.

## Founder feedback 2026-12-03

Founder prefers B, Flight Strip (preference, not approval). Twenty Flight Strip variants
(palette, type, strip shape, layout, density), all computed ≥4.5:1 AA in light and dark:
https://claude.ai/artifact/4Tc8SHUjepu8vCkZMtrExB. Awaiting a shortlist.

Shortlist 2026-12-03: 10 Glass Cockpit, 11 Ops Teal, 15 Eurocontrol, 19 Holding Pattern. Drawn on
home, approvals list, approval request and agent run (wide + phone, light + dark; all computed
≥4.5:1): https://claude.ai/artifact/N3LcvtmVhD1D7AoTjW8yPa. Awaiting a single pick.

2026-12-03: 15 Eurocontrol removed. Remaining palettes 10, 11, 19 shown with 28 font pairings
(Google Fonts) on the approval and home screens: https://claude.ai/artifact/PNV92LSsiEdpa6Y71y2Gry.
Awaiting palette + font shortlist.

## Direction chosen 2026-12-03 (founder)

**19 Holding Pattern + IBM Plex Sans / IBM Plex Mono.** Flight Strip structure: rounded strip
chips, decision bar under the strip, 12 px radius, 40 px rows, sentence-case labels; dark first.

| Token       | Light     | Dark      |
| ----------- | --------- | --------- |
| background  | `#f4f0f7` | `#160f1c` |
| surface     | `#ffffff` | `#21182a` |
| foreground  | `#1c1224` | `#f1eaf6` |
| muted       | `#574a63` | `#b3a6c0` |
| border      | `#ddd3e5` | `#3a2e47` |
| primary     | `#3f6b00` | `#b8f25c` |
| on primary  | `#ffffff` | `#160f1c` |
| accent (agent) | `#005f8a` | `#7fd3ff` |
| success / warning / destructive | `#17703c` / `#8f4a00` / `#b4181e` | `#5ed38a` / `#f2b14c` / `#ff7b7b` |

Type: IBM Plex Sans 400/600 for UI text; IBM Plex Mono for ids, versions, digests, money
(OFL, Google Fonts). This is direction approval only; visual approval of the full mockups is
still required before implementation.

## Visual mockups 2026-12-03

Evidence: `docs/design/visual-identity-mockups/holding-pattern/` (README lists checks: axe 0
violations on 24 renders, no reflow at 375/768/1440 or 200% zoom). Review page:
https://claude.ai/artifact/JeU551R72NwUS8b5z9wsUQ. The earlier exploration pages linked above
were removed from claude.ai on 2026-12-03 and no longer open.

Visual approval: APPROVED by the founder 2026-12-03 — Holding Pattern palette + IBM Plex Sans/Mono,
Flight Strip layout, both light and dark schemes kept. Implementation may start.
