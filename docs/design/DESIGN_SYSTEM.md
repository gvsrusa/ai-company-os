# Design system — AI Company OS web

Source of truth for tokens: `apps/web/src/app/globals.css`. Origin: Concept B "Workbench"
(`docs/design/m1-concepts.md`, ADR-0014). **Status: selected by engineering; founder/design
approval pending.** Do not invent new tokens; extend this file (and get approval) first.

## Experience principles

1. Primary task visible within the first viewport.
2. Stable patterns across similar screens (rail + record pane + edit form).
3. Show exactly what is stored, who can change it, and whether an edit collided (version badge).
4. Never imply agents, metrics or activity that do not exist (no fake data — see CLAUDE.md).
5. Keyboard and screen-reader accessible; see `docs/design/a11y-audit.md`.

## Tokens (light / dark via `prefers-color-scheme`)

| Token              | Light   | Dark    | Role                              |
| ------------------ | ------- | ------- | --------------------------------- |
| `--ink`            | #17212f | #e7ecf2 | body text                         |
| `--fog`            | #edf0f3 | #111820 | page background                   |
| `--paper`          | #ffffff | #18212c | surfaces                          |
| `--slate`          | #566375 | #a6b2c1 | muted text                        |
| `--line`           | #c7cfd9 | #34404f | borders                           |
| `--teal`           | #0b6b66 | #4fc2b8 | primary action, links, focus ring |
| `--teal-ink`       | #ffffff | #08201e | text on teal                      |
| `--teal-wash`      | #e3f1ef | #15302e | selected/primary wash             |
| `--alert`          | #a4251c | #ff8f86 | error / destructive               |
| `--alert-wash`     | #fbeceb | #3a1d1b | error background                  |
| `--radius-control` | 6px     |         | controls                          |
| `--space`          | 1rem    |         | base spacing unit                 |

- Typography: Atkinson Hyperlegible (`--font-atkinson`), fallback `system-ui`; 1rem / 1.5.
- Focus: 3px solid `--teal` outline, 2px offset, `:focus-visible` only.
- Motion: none by default; `prefers-reduced-motion` disables all transitions.

## Component inventory

Existing implementations live in `apps/web/src`. Before adding a component, check there for:
skip link, sidebar (organization box, workspace links with the approvals count, companies with
the open company's sections and a "More sections" disclosure, account; collapses to a Menu
below 1024 px), record header with breadcrumb and version badge, section title for company
section pages, primary `.btn`, attention list, "Waiting for you" list, band (a section separated
by a rule and a small-caps label), one-line rows (`.rows`), on-demand form (`.composer.on-demand`,
revealed by `:target`), task list, grouped `<details>` rows, forms/fields, alerts (problem+json
errors), conflict (stale version) notice, empty state, destructive confirmation. The top bar
remains only on the organization picker and join pages.

Shell and surface (visual refresh, Direction B — `docs/design/visual-refresh.md`): the sidebar
sits on `--fog`; content is one `--paper` surface. Refreshed screens (organization home, company
home, approvals) use bands and rows; the only boxed element is "Waiting for you" (`--fog` with an
`--alert` left rule). Sidebar rows are 36 px with a mouse and 44 px on touch and below 1024 px.
The current page is `aria-current="page"` (teal wash + inset rule); its parent company is
`aria-current="location"` (teal wash). No new tokens were added.

## Content and structure

- One dominant action per screen.
- Labels describe actions and outcomes, not internal terms.
- No decorative cards, gradients, shadows or icon badges without a task justification.
- Realistic fixture data in acceptance screenshots; never lorem ipsum, never fake activity.
- Never communicate state by color alone.

## Platform rules (web only)

Responsive 375 / 768 / 1440 px; keyboard navigation; hover/focus/disabled states; 200% zoom;
light and dark schemes.

## Approved patterns

Screenshots per milestone: `docs/design/m1-screens/` … `m6-screens/`.
Project workspace: `docs/design/project-workspace-implemented/`. Visual refresh (shell, organization
home, company home, approvals): `docs/design/visual-refresh-implemented/`.
