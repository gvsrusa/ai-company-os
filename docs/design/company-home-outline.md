# Company home — objective outline with status summary

Status: DRAFT (approval gates waived by founder, see Design approval)
Owner: founder (approval), engineering (draft)
Platform: web
Last reviewed: 2026-11-27

Supersedes the company-home section of `visual-refresh.md` (APPROVED) **only once this spec is
approved**. Evidence: prototype branch `prototype/company-home` @ 7e315f9 (variants A–D via
`?variant=`) and the independent `ux-auditor` report of 2026-11-27 (screenshots under the
session scratchpad `ux-audit/`, findings P1-1…P3-4). Persona and job ranking are assumptions
carried over from `visual-refresh.md`; no interviews or analytics exist.

## User and job to be done

- Primary user: technical solo founder, usually owner and only human (assumption).
- Primary task / outcome: answer "is anything in this company off, and which project do I open?"
- Secondary tasks: see why each project exists (its objective); create a project; reach
  objectives and departments.
- Risks and constraints: every number comes from data the page already loads; counts must never
  present a page size as a total (DESIGN_SYSTEM principle 3); existing tokens and components
  only; one primary action; auditor sees no write controls (members may create projects, objectives and departments but not edit the company).

## Journey

Company tab → status line (anything paused?) → scan objective outline → open project → back.
Or: empty company → "Create the first project" → project appears under "Not linked".
Recoverable errors: validation and stale version use the existing form patterns; permission
denied shows the read-only note.

## Information hierarchy

1. Must notice: "Waiting for you" (unchanged from `visual-refresh.md`; only if items exist),
   then one status line: project counts by status.
2. Must understand: objectives in order, each with its projects (name, status, last changed).
3. Must act: **New project** (sole primary button). "New objective" is a text link in the
   outline heading. Department create/edit stays in the Departments aside (no company Settings
   page exists; building one is out of scope).

## Layout (chosen: variant C base + variant D summary)

```
[Header: company name · Search · Edit company · New project]
Waiting for you (n)                         ← only when n > 0
Planned 2 · Active 5 · Paused 1 · Archived 0   (first 100 shown)   ← status line
┌ main (outline) ───────────────────────────┐ ┌ aside (≥1024 px) ─────┐
│ ## Launch self-serve onboarding           │ │ Organisation          │
│    [Proposed] · Due 2026-12-31 · 2 projects│ │ Departments (links)   │
│    • Commerce        [Active]  2 min ago  │ │ People count          │
│    • Billing rework  [Paused]  1 h ago    │ │ Manage in Settings →  │
│ ## Not linked to an objective · 1 project │ └───────────────────────┘
│    • Docs site       [Planned] 3 d ago    │
│ [ListPages: Next page]                    │
└───────────────────────────────────────────┘
```

- Status line: one `<p>` with all four `PROJECT_STATUSES` (planned, active, paused, archived),
  zero counts included so "nothing paused" is stated. Counts from loaded projects. When the
  list is paged, append "(N on this page)" — never present it as a total. (Audit P1-2, P2-2.)
- Objective group: `h2` contains only the objective title (link); badge, due date and
  "N projects" sit beside it in muted text, sentence case. (P3-2.)
- "Not linked to an objective" group rendered only when it has projects. (P2-4.)
- Project row: name (link, wraps), `StatusBadge`, `<time>` relative age with
  `whitespace-nowrap`. Below 640 px: name on line 1, badge + age on line 2. (P2-3.)
- Borders use `border-border` explicitly everywhere. (P2-1.)
- Paging: existing `ListPages` under the outline when `nextCursor` exists. Per-group counts
  are labelled "N shown" when paged.
- Aside: read-only org context; stacks below main under 1024 px.

## States

- Default: as above.
- Loading: server-rendered; existing route loading behaviour.
- Empty (no projects): existing `<Empty>` with "Create the first project" replaces the outline
  and status line; header button hidden (same rule as project workspace). (P1-1.)
- No objectives but projects exist: single "Not linked" group plus "New objective" link.
- Partial / paged: "(N on this page)" on status line and group counts; `ListPages` visible.
- Validation error / stale version: existing form patterns, unchanged.
- Network error / offline: existing `error.tsx`.
- Permission denial (auditor): no New project, New objective or New department, read-only note.
  Members keep create controls (authz `project.create`, `objective.write`, `catalog.write`).
- Long content: titles and names wrap; badges, counts and times never wrap; no horizontal
  page scroll at 375 px or 200% zoom.
- Destructive confirmation: N/A — no destructive action on this screen.

## Visual direction

- Chosen direction: C (outline + org aside) with D's status summary as a single text line.
  Rejected: B (horizontal lanes fail on phones, 7400 px lanes when paged, fights arrow keys);
  D alone (statuses only from data, weak objective context); A unchanged (project table hides
  Status/Changed behind horizontal scroll with real-length names).
- Reference: prototype screenshots `acme-C-*.png`, `acme-D-*.png`, `long-C-1440.png`.
- Tokens/components: `DESIGN_SYSTEM.md` tokens only; `StatusBadge`, `Empty`, `ListPages`,
  existing header. No new colours, cards, shadows or animation.
- Navigation: no global keyboard shortcuts on this page (prototype switcher is removed).
- Responsive: ≥1024 two columns (main + aside); <1024 single column, aside after main.
- Focus order: header actions → Waiting for you → status line (not focusable) → objective
  links → project links → paging → aside links.
- Text scaling / contrast: must hold axe 0 violations (light + dark) as the prototype did.
- Announcements: none new; existing form error announcements unchanged.

## Data mapping (no API change)

| UI                   | Source                                                      |
| -------------------- | ----------------------------------------------------------- |
| Status line counts   | loaded `ProjectPage.items` grouped by `status`              |
| Objective groups     | `ObjectiveList` + projects' `objectiveId`                   |
| Paged flag           | `ProjectPage.nextCursor`                                    |
| Aside departments    | `DepartmentList` + `loadPeople` (already loaded)            |

## Acceptance criteria

- [ ] New project is the only primary button; reachable in empty state
- [ ] Status line shows all four statuses, zeros included; "(N on this page)" when paged
- [ ] No count anywhere reads as a total when paged; `ListPages` present when paged
- [ ] Empty "Not linked" group never rendered
- [ ] No horizontal page scroll at 375 / 768 / 1440 and 200% zoom
- [x] Department create/edit kept in the aside
- [x] Auditor sees no write controls (negative e2e test, admin-ui.spec.ts)
- [x] New project dialog offers an optional Objective select (contract `ProjectCreate.objectiveId`)
- [ ] Screenshots of running app at 375 / 768 / 1440, light + dark
- [ ] Keyboard walk + axe 0 violations; independent `/ux-audit` pass
- [ ] Human approval recorded

## Design approval

Approved by: not approved. On 2026-11-27 the founder told the agent (chat) not to ask for
approvals and to iterate on the design from the audit until no AI slop remained.
Approval notes: mockups `enterprise-ui-mockups/company-home.html` (+ `company-home/` renders,
12 views, axe 0, no h-scroll) iterated 3x; app implementation iterated 2x more in the browser.
