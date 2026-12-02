# Design system — AI Company OS web

Direction: **Ledger** (`docs/design/enterprise-ui.md`, APPROVED by the founder 2026-11-23).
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

| Token                  | Light   | Dark              | Role                                    |
| ---------------------- | ------- | ----------------- | --------------------------------------- |
| `--background`         | #ffffff | #09090b           | content surface                         |
| `--foreground`         | #09090b | #fafafa           | body text                               |
| `--sidebar`, `--muted` | #f4f4f5 | #18181b / #27272a | canvas behind the surface, muted fills  |
| `--muted-foreground`   | #52525b | #a1a1aa           | secondary text                          |
| `--border`             | #e4e4e7 | #3f3f46           | borders, table rules (dark 1.9:1)       |
| `--input`              | #71717a | #8b8b94           | form-control borders (3:1, WCAG 1.4.11) |
| `--primary`, `--ring`  | #4338ca | #818cf8           | primary action, focus ring, current tab |
| `--primary-foreground` | #ffffff | #09090b           | text on primary                         |
| `--destructive`        | #b91c1c | #f87171           | errors, destructive actions             |
| `--success`            | #166534 | #4ade80           | good states                             |
| `--warning`            | #92400e | #fbbf24           | waiting states, attention edge          |
| `--info`               | #1d4ed8 | #60a5fa           | informational (reserved)                |
| `--radius`             | 0.5rem  |                   | 8 px cards and controls, 12 px surface  |

System settings (`globals.css`, utilities layer): `prefers-contrast: more` raises `--border`
and `--line` to #71717a / #8b8b94 and secondary text to #3f3f46 / #d4d4d8;
`prefers-reduced-transparency` swaps the blurred dialog scrim for solid 50% black; on
`pointer: coarse` fields are 44 px tall with 16 px text (no iOS focus zoom).

The legacy layer still reads `--ink`, `--fog`, `--paper`, `--slate`, `--line`, `--teal*` and
`--alert*`; they hold the Ledger values above and disappear with that layer.

- Typography: Inter (`--font-inter`), fallback `system-ui`. Body 0.875rem / 1.45; h1 1.5rem /
  600; section titles 1.125rem / 600; table headers and labels 0.75–0.875rem / 500. Weights 400,
  500, 600. Monospace (`ui-monospace`) for versions, timestamps, model names, ids.
- Shape: 1 px borders; shadow only on dialogs, drawers and toasts.
- Density: table rows 40 px; controls 32–36 px with a mouse and at least 44 px below 1024 px.
- Icons: Lucide, 16 px, always next to a word or with an accessible name.
- Focus: visible ring in `--ring` on every interactive element.
- Motion: only on overlays (fade/slide, 100–200 ms); removed under `prefers-reduced-motion`.

Contrast: the success and warning colours were darkened from the first sketch after the mockups
measured 4.45:1 on their tinted badges; the final values pass axe (WCAG AA) in the mockups and in
the app (`enterprise-ui-implemented/README.md`). Form-control borders use `--input`, darker than
the approved mockups drew, to reach 3:1 against the surface (WCAG 1.4.11).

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
