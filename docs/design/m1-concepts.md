# M1 design concepts — Company & Project workspace

Status: **Direction B selected by engineering; founder/design approval pending** (PRD §18 design bar, ADR-0014).

## Brief

Who: a technical solo founder. Job: create a tenant, companies and projects; see exactly what is
stored, who can change it, and whether an edit collided with someone else's. M1 has no agents,
metrics or activity — the screens must not imply otherwise.

## Concept A — "Ledger"

Single full-width table per level (tenants → companies → projects); records open in a drawer.

```
┌ AI Company OS ─────────────────────────── Alpha Labs ▾  Alice ┐
│ Companies                                     [New company]   │
│ Name          Slug        Status   Version  Updated           │
│ Acme Corp     acme        Active   3        16 Nov 20:14      │
│ ...                                                          │
└───────────────────────────────────────────────────────────────┘
```

- dense, scannable, scales to many rows. − hierarchy is lost (company ↔ projects needs navigation
  round-trips); drawer editing hides the concurrency story; table-first UI reads as generic admin.

## Concept B — "Workbench" (selected)

Persistent rail with the tenant's companies; the main pane is the selected record with its
children and its edit form. Each record header carries a **version stamp** (the one bold
element) — the same number the API uses for If-Match, so a conflict is visible, not mysterious.

```
┌ AI Company OS          Alpha Labs (owner)            Alice · Sign out ┐
├──────────────┬────────────────────────────────────────────────────────┤
│ Companies    │  Acme Corp                                   ( v3 )    │
│ ▸ Acme Corp  │  acme · Active · updated 16 Nov 20:14                   │
│   Globex     │  ─ Edit company ─ name [Acme Corp] status [Active ▾]   │
│ + New        │  ─ Projects ─ Analytics Platform   analytics  Active    │
│              │  ─ New project ─ slug [ ] name [ ] description [ ]     │
└──────────────┴────────────────────────────────────────────────────────┘
narrow (<760px): rail becomes a disclosure above the record.
```

- hierarchy always visible; editing and children together; version stamp teaches concurrency.
  − rail limits company count before scrolling (paginated "Show more").

## Tokens

| Token                                                                              | Value     | Use                                                   |
| ---------------------------------------------------------------------------------- | --------- | ----------------------------------------------------- |
| ink                                                                                | `#17212F` | text, header                                          |
| fog                                                                                | `#EDF0F3` | page ground                                           |
| paper                                                                              | `#FFFFFF` | record surfaces                                       |
| slate                                                                              | `#566375` | secondary text (7.0:1 on paper)                       |
| line                                                                               | `#C7CFD9` | dividers, input borders                               |
| teal                                                                               | `#0B6B66` | primary action, version stamp, focus (6.4:1 on paper) |
| alert                                                                              | `#A4251C` | errors                                                |
| Dark scheme mirrors the roles (ground `#111820`, paper `#18212C`, teal `#4FC2B8`). |

Type: Atkinson Hyperlegible Next (designed for low-vision legibility) for everything; scale 14/16/20/28,
weights 400/600/700, sentence case, no all-caps labels. Left-aligned throughout.

Principles: real server data only; empty states invite the next action; every error says what
happened and how to fix it; focus always visible; works at 360px.
