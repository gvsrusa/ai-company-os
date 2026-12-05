# Design system — AI Company OS web

Direction: **Panes** (direction A, chosen by the founder 2026-12-05; ADR-0213):
a quiet list beside the open record, structure from type, whitespace and hairlines instead of
boxes, one lime accent. It replaces Console (ADR-0212) and the rejected Blueprint; the left
sidebar and Ledger's pattern rules still hold.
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

| Token                         | Light             | Dark              | Role                                |
| ----------------------------- | ----------------- | ----------------- | ----------------------------------- |
| `--background`, `--card`      | #ffffff           | #0e0e0f           | record canvas                       |
| `--list`                      | #fafafa           | #121213           | list pane                           |
| `--sidebar`                   | #f3f3f4           | #09090a           | navigation                          |
| `--hover` / `--select`        | #ececee / #eef5dc | #1b1b1d / #1e2414 | row hover / open row                |
| `--foreground`                | #0b0b0c           | #ededee           | text                                |
| `--muted-foreground`          | #4f4f57           | #a8a8ae           | secondary text                      |
| `--faint`                     | #66666e           | #8d8d94           | labels, counts, timestamps          |
| `--border`                    | #e6e6e9           | #242427           | hairlines                           |
| `--border-strong`, `--input`  | #8a8a92           | #6a6a71           | control borders (3:1, WCAG 1.4.11)  |
| `--primary`                   | #84cc16           | #c5f04a           | the one primary action (black text) |
| `--accent-mark`               | #4d7c0f           | #c5f04a           | open-row marker                     |
| `--ring`                      | #0b0b0c           | #ededee           | focus ring (ink, visible on lime)   |
| `--person`                    | #8a5300           | #f2b860           | waiting on a person                 |
| `--success` / `--destructive` | #2f6b1a / #b42318 | #9fd67a / #ff8b7e | status only, with a word and icon   |
| `--radius`                    | 6 px              |                   | everything                          |

Every text pair is ≥ 4.5:1 (lowest: accent-mark on white, 5.0) and every control border ≥ 3:1.
`prefers-contrast: more` strengthens hairlines; on `pointer: coarse` fields are 44 px.

The legacy layer's `--ink`, `--fog`, `--paper`, `--slate`, `--line`, `--teal*` and `--alert*` hold
Panes values and disappear with that layer.

- Typography: Geist 400/500/600 (`--font-geist`); titles 26 px/600, section heads 13 px/600,
  body 14 px. Geist Mono (`--font-geist-mono`) for ids, revisions, digests and times; never for a
  label or heading. Sentence case, never tracked capitals.
- No boxes: `Section` is a head over content; `Strip` is a properties grid between hairlines;
  notices are a 2 px left rule coloured by meaning.
- List pane (`ListPane`, `components/list-pane.tsx`): a record's siblings grouped by state, the
  open row marked, from 1280 px, after the record in DOM order. Used by the task page, the run
  page and the approval record.
- Home inbox (`.inbox`), phone tab bar (`TabBar`) and J/K list keys (`ListKeys`) live in
  `components/panes-client.tsx` and `globals.css`.
- Facts column (`.record-doc` / `.record-props`): a record's people and details beside its body
  from 1280 px. Row actions in long lists use `.row-quiet` (borderless until hover or focus).
- Status (`StatusBadge`): coloured word plus icon, no chip.
- Density: list rows 34 px, table rows 36 px, controls 32 px (44 px below 1024 px / coarse).
- Icons: Lucide, 14–16 px, always with a word or an accessible name.
- Motion: colour only, ≤ 150 ms; removed under `prefers-reduced-motion`.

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

Mockups and running-app evidence for Ledger, v6 and Panes were removed on 2026-12-05 (git
history before that date). The canvas map's are in `docs/design/flows/f07-canvas/` and
`docs/design/canvas-map-implemented/`. The e2e suites write their screenshots to
`test-results/screens/m*/` (gitignored, refreshed on every run). Earlier evidence
(`m1-screens/` … `m6-screens/`, `project-workspace-implemented/`, `visual-refresh-implemented/`)
was removed from the working tree on 2026-11-28 and remains at commit `0890052`.
