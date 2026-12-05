# Design system — AI Company OS web

Direction: **Console** (Hallmark theme; `docs/design/console-paper/README.md`, APPROVED by the
founder 2026-12-04; ADR-0212): warm paper in light, graphite in dark, the left sidebar kept. It
replaces Holding Pattern (ADR-0211); Ledger's layout and pattern rules still hold.
Foundation: shadcn/ui on Base UI with Tailwind CSS v4 (ADR-0049). Source of truth for tokens:
`apps/web/src/app/globals.css`. Components: `apps/web/src/components/ui/` (stock shadcn) and the
app-level pieces listed below. Do not invent tokens or restyle stock components per screen;
extend this file (and get approval) first.

The previous system (Concept B "Workbench", teal on grey, Atkinson Hyperlegible) is retired. Its
stylesheet survives in `@layer legacy` for screens not yet rebuilt; see "Migration" below.

## Experience principles

1. Primary task visible within the first viewport; a record's decision sits above its tabs.
2. Stable patterns across similar screens (see "Pattern rules").
3. Show exactly what is stored, who can change it, and whether an edit collided (version shown in
   monospace; stale-version notice on every edit).
4. Never imply agents, metrics or activity that do not exist (no fake data — see CLAUDE.md).
5. Every action ends in visible feedback; irreversible actions ask first.
6. Keyboard and screen-reader accessible; see `docs/design/a11y-audit.md`.

## Tokens (light / dark via `prefers-color-scheme`)

Values are oklch in `globals.css`; hex here is the sRGB rendering.

| Token                     | Light   | Dark    | Role                                                |
| ------------------------- | ------- | ------- | --------------------------------------------------- |
| `--background`            | #faf8f4 | #0d1013 | page canvas                                         |
| `--card`                  | #fefdfb | #15191c | surfaces: panels, strips                            |
| `--sidebar`, `--muted`    | #f3f0ea | — / #1e2226 | sidebar, queue pane, muted fills, hover        |
| `--foreground`            | #17130f | #eceff2 | body text                                           |
| `--muted-foreground`      | #625c58 | #9da2a8 | secondary text                                      |
| `--border`                | ≈#e2ddd6 | ≈#33383d | rules between rows and panels                    |
| `--border-strong`         | —       | —       | link underlines, outline buttons                    |
| `--input`                 | #8a8580 | #646a70 | form-control borders (3:1, WCAG 1.4.11)             |
| `--primary`, `--person`   | #a15c00 | #f7b83d | amber: a person, waiting on a person, the primary action, focus |
| `--agent`, `--info`       | #116bb5 | #6ebcfc | blue: a value the system wrote; agent-authored work |
| `--success`               | #197037 | #61cb7c | good states                                         |
| `--destructive`           | #b6322d | #f66d67 | errors, destructive actions                         |
| `--*-soft`                | tints   | tints   | chip fills under the matching text colour           |
| `--radius`                | 10 px   |         | panels; controls 6 px; chips 4 px                   |

Every text pair computes ≥ 4.5:1 and every control border ≥ 3:1 in both modes.
`prefers-contrast: more` strengthens `--border`/`--line` and secondary text;
`prefers-reduced-transparency` swaps the blurred scrim for solid `--scrim`; on `pointer: coarse`
fields are 44 px tall with 16 px text.

The legacy layer still reads `--ink`, `--fog`, `--paper`, `--slate`, `--line`, `--teal*` and
`--alert*`; they hold the Console values and disappear with that layer.

- Typography: Host Grotesk (`--font-host`) 400/500 for everything people read; nothing above 500;
  labels 0.75–0.875rem / 500, sentence case, never tracked capitals. Atkinson Hyperlegible Mono
  (`--font-atkinson-mono`) for ids, revisions, versions, digests, times and counts; never for a
  label, heading or button. Both SIL OFL 1.1, self-hosted by `next/font`.
- Colour means one thing each: amber is a person; blue is the system. Green and red only for
  status. Links are ink with a quiet underline that turns amber on hover.
- Status (`StatusBadge`): a 4 px-radius chip on a soft tint with a word and an icon. Never a
  coloured border around a cell.
- Strip (`Strip` in `components/bits.tsx`): a record's key facts as one ruled surface.
- Approval record: the pending queue (`ApprovalQueue`) beside the record at ≥ 960 px; a
  promotion's revision set large in mono under the title (`PageHead reading`); request, decisions
  and outcome as one Trail.
- Lists: server cursor pages (`ListPages`) when the API pages; otherwise `Paged`.
- Shape: 1 px hairlines; no resting shadows; depth by lightness steps.
- Density: table rows 40 px; controls 32–36 px with a mouse and at least 44 px below 1024 px.
- Icons: Lucide, 16 px, always next to a word or with an accessible name.
- Focus: visible ring in `--ring` on every interactive element.
- Motion: colour and transform only, 120–200 ms; removed under `prefers-reduced-motion`.

## Pattern rules

- **Modal dialog** (`FormOverlay`): a short, focused task of about five fields or fewer.
- **Right-hand drawer** (`FormOverlay kind="sheet"`): a longer create/edit where the list should
  stay in view. 480 px wide, full width on phones.
- **Inline**: only the page's primary decision.
- **Tabs** (`TabNav`): a record or section with four or more distinct regions. Tabs are links
  (`?tab=`), so each has a URL and Back works; the current one is `aria-current="page"`.
- **Toast** (Sonner, bottom right): success of an action. Errors are never shown only in a
  toast; they appear in the form, next to their cause.
- **Confirmation** (`ActionForm` `confirm`, or a server-asked `FormState.confirm`): every
  irreversible action. The dialog names what happens; Cancel leaves everything unchanged.
- **Status** (`StatusBadge`): a word plus an icon; colour is never the only signal.
- **Empty state** (`Empty`): icon, one sentence, and the one action that fills it.
- **Read-only**: no write controls at all, and a "Read-only" note in the page header.
- **Errors inside an organisation** keep the sidebar: `app/t/[tenantId]/error.tsx` and
  `not-found.tsx`. There is no loading skeleton: pages are server-rendered and a streamed
  skeleton broke reflow at 320 px and the skip-link tab order while it was on screen.

## Component inventory

Stock shadcn (`components/ui/`): alert-dialog, badge, button, card, dialog, empty, sheet,
sonner, table. Add others with the pinned `shadcn` CLI when a screen needs them.

App-level (`components/`):

- `overlay.tsx` — `FormOverlay` (button + dialog or drawer around a form) and `useCloseOverlay`.
- `action-form.tsx` — generic server-action form: field errors with focus, idempotency key,
  success toast that also closes its overlay, confirmation dialog.
- `fields.tsx` — `Field`, `SelectField`, `Submit` (adds Cancel inside an overlay), `FormError`.
- `bits.tsx` — `PageHead`, `Section`, `StatusBadge`, `TabNav`, `Mono`.
- `rail.tsx` — the sidebar: organisation, Home / Approvals (count) / Operations, companies with
  the open company's sections and "More sections", account. Below 1024 px it is a Menu
  disclosure showing the current place.
- `approvals.tsx` — "Waiting for you" (amber left edge, one button per row).
- `workspace-bar.tsx` — sidebar collapse (cookie) and the "Search or jump to…" command palette
  (⌘K / Ctrl+K; Base UI Combobox in a dialog).
- `peek.tsx` — row preview: a "Preview <name>" button opening a drawer with the record's summary.

Shell: the sidebar sits on the canvas; content is one bordered, rounded surface; a page's
breadcrumb (`nav.crumbs`) is the strip along the top of that surface from 1024 px.

## Migration

Every screen under `/t/<organization>/` is built on these components. `@layer legacy` remains
for the organization picker, join and signed-out pages and for markup the converted screens still
share with it (`dl.kv`, `notice`, `tag`, `digest`, `pre.code`, the asset-graph tree, form fields).
New or rebuilt UI uses `components/ui/*` and utilities; do not add rules to the legacy layer.

## Content and structure

- One dominant action per screen.
- Labels describe actions and outcomes, not internal terms.
- No decoration without a task: no gradients, illustrations, charts or avatars the data does not
  back.
- Realistic fixture data in acceptance screenshots; never lorem ipsum, never fake activity.

## Platform rules (web only)

Responsive 375 / 768 / 1440 px; keyboard navigation; hover/focus/disabled states; 200 % zoom;
light and dark schemes.

## Approved patterns

Mockups: `docs/design/enterprise-ui-mockups/ledger/`. Running app:
`docs/design/enterprise-ui-implemented/`. The e2e suites write their screenshots to
`test-results/screens/m*/` (gitignored, refreshed on every run). Earlier evidence
(`m1-screens/` … `m6-screens/`, `project-workspace-implemented/`, `visual-refresh-implemented/`)
was removed from the working tree on 2026-11-28 and remains at commit `0890052`.
