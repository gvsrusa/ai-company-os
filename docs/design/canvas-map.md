# Canvas map (`/t/[tenantId]/map`)

Status: APPROVED
Owner: founder
Platform: web
Last reviewed: 2026-12-05

Approved by the founder on 2026-12-05 ("good now implement") after reviewing docs/design/flows/f07-canvas.

## User and job to be done

- Primary user: a technical solo founder running one company with a few people and AI employees.
- Situation: wants to see the whole company at once, what holds what, who works on what and what
  waits on whom, without opening five list pages.
- Primary task / outcome: spot what is failing or waiting on a person, select it, read the facts,
  then go to the full page to act.
- Secondary tasks: follow a dependency chain; see an AI employee's latest run and whole run
  history; see what was approved and executed; see this month's spend against the limit; give an
  AI employee a task without leaving the map (ADR-0216).
- Risks and constraints: real data only; existing pages stay unchanged and keep every function;
  the map's one mutation is "Give <agent> a task", composed from the existing task and run
  endpoints (ADR-0216); every other action links to the full page.

## Journey

Rail or tab bar "Map" -> map opens with the company selected -> the founder scans the status
words (red only for failure or can't run, amber only for waiting on a person) -> selects a node
(click, Tab+Enter) -> the URL becomes `?node=<key>`, the camera glides to it, the inspector shows
its facts -> "Open full page" or "Review this task" goes to the existing page for actions. Back
restores the previous selection; a direct link or refresh opens the same node. An unknown or
stale node key falls back to the company; a task or run that no longer exists shows a "not found"
inspector with a link back.

## Information hierarchy

1. Status words on nodes (failed, can't run, waiting for review/approval).
2. Relations: holds, works on, waits on, produced, ran (labelled edges, highlighted for the selection).
3. The inspector's links to the full page where the action lives.

## States

- Default: company selected, inspector beside the map (desktop) or a half-height sheet (phone).
- Loading: server-rendered page; the route has no `loading.tsx` because sibling routes have none
  and the design system forbids skeletons. Soft navigations keep the previous map until the new
  inspector arrives.
- Empty: no company -> a sentence and a link to the organisation home. No project -> "No project
  yet" note in the work frame. Empty lanes and frames are words ("Nothing ready", "Nothing
  proposed", "Nothing to review", "No applications"), never invented items.
- Partial: optional reads (spend limit, applications, deployment traces) are dropped individually
  if they fail; the rest of the map renders.
- Error: a failing required read uses the app's error boundary (RFC 9457 problem message).
- Permission denied: reads are made as the caller through `api()`; a 403/404 for a node shows
  the "not found" inspector, and lists only contain what the caller may see.
- Long content: titles wrap to two lines on nodes and fully in the inspector; identical tasks
  collapse into one node ("Proposed, 7 copies"); lanes draw at most 10 tasks plus a "N more on
  the project's task list" link; the inspector scrolls on its own.
- Validation: "Give <agent> a task" validates with `TaskCreate` and shows the API's RFC 9457
  problems in the form; a step that fails after the task was created says what exists and links
  to the task on the map. Hidden with the real reason when there is no project, the viewer is an
  auditor, the agent is paused, none of its models is allowed, or the project's monthly limit is
  used up and the agent has an allowed paid model (the server action re-checks this before it
  creates anything, so no orphan task is left). Field messages are plain ("Enter a title.",
  "Use at most 300 characters."); Description and Acceptance criteria are marked "(optional)".
  No destructive action.
- Spend limit: used up (nothing available) is a fail status on the project node and in the
  company, project and work inspectors; less than one run's cost budget left is a wait status.
  Months read as "December 2026 (UTC)".
- Run history: 20 runs per page; "Show older runs" follows the API cursor (`?runs=`), "Show the
  newest runs" returns; an agent with no runs says only "<name> has not run yet.".

## Data sources

Every fact is read as the caller through `api()`; nothing is invented.

| On the map                             | Read                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Company, projects, objectives          | `/v1/tenants/{t}/companies`, `/v1/companies/{c}/projects`, `/objectives`                                         |
| Team                                   | `/v1/companies/{c}/agents`, `/execution-policy`, `/v1/tenants/{t}/members`, `/reviewer-candidates`               |
| Work, waits, latest run                | `/v1/projects/{p}/dashboard`, `/v1/projects/{p}/tasks?view=active` and `view=finished&state=accepted`            |
| Applications                           | `/v1/companies/{c}/applications`, deployment traces of work-queue items                                          |
| Approvals waiting                      | `/v1/tenants/{t}/approvals` (the approval center)                                                                |
| Approvals executed                     | `/v1/companies/{c}/approval-requests?status=executed&limit=100` ("100+" when full)                               |
| An AI employee's stats and run history | `/v1/agents/{a}/runs` (every project, totals over all runs)                                                      |
| Spend this month against the limit     | `/v1/projects/{p}/spend-limit` (`month`, settled + held, available: the UTC month the limit is enforced in)      |
| Which allowed models cost money        | `/v1/companies/{c}/model-endpoints` (priced aliases; unreadable: every `openai-compatible` route counts as paid) |
| Spend since the project started        | `/v1/projects/{p}/dashboard` usage                                                                               |
| Give <agent> a task                    | `POST /v1/projects/{p}/tasks`, `POST /v1/tasks/{id}/transitions` (`ready`, If-Match), `POST /v1/tasks/{id}/runs` |

The agent node's "N recent runs in <project>" is the project's last 20 runs; the inspector's
stats are the agent's whole history.

## Visual direction

- Direction A/B/C: see `docs/design/flows/f07-canvas` (Canvas chosen).
- Chosen direction: Canvas, a pannable dot-grid map of frames and nodes with an inspector.
- Tokens: Panes identity tokens plus four canvas tokens (`--canvas`, `--canvas-dot`,
  `--canvas-node`, `--canvas-edge`, light and dark) in `apps/web/src/app/globals.css`.
- Navigation and gestures: drag to pan, wheel or pinch to zoom, arrow keys pan, `+`/`-`/`0`
  zoom, toolbar zoom with a percentage, minimap (click to move), Layers panel (`L`, pushes the
  map aside on desktop, a menu on phone).
- Responsive: ≥1024 px inspector column; below, a bottom sheet with three states (half, full
  height, map only). At full height the map is inert; Escape folds it back. The minimap shows
  below 1024 px only in map-only mode, never below 640 px or on short screens (≤700 px tall,
  e.g. 200 % zoom), where the zoom bar moves up beside Layers and the half sheet takes 30 %.
  Controls are 44 px on touch widths. No sideways page scroll.
- Keyboard: single-key shortcuts act only with focus on the map or nothing; a focused node is
  moved clear of the floating controls (zoomed out if it is taller than the free band).

## Accessibility

- Accessible names and roles: region "Map of the company …"; nodes are links whose names carry
  kind, title and status word; the selected node has `aria-current`; Layers is a button with
  `aria-expanded` controlling a navigation; the inspector is a complementary landmark with an h1.
- Focus/navigation order: Layers, then nodes in reading order (frame by frame); a focused node
  off screen is panned into view; `:focus-visible` rings.
- Text scaling / contrast: text ≥4.5:1, control borders ≥3:1 in light and dark; status is
  always a word with an icon, never colour alone; forced-colors rule.
- Motion: camera glide is transform-only and disabled under `prefers-reduced-motion`.

## Acceptance criteria

- [x] Clear primary task
- [x] Main flow can be completed without guidance
- [x] Loading/error/recovery verified
- [x] Browser screenshot evidence: `docs/design/canvas-map-implemented/`; ADR-0216 additions in
      `docs/design/canvas-map-data-implemented/` (375, 768, 1440 and a 200 % zoom equivalent;
      `limit-used-up-*` for the used-up monthly limit)
- [x] Keyboard checks (`tests/e2e/canvas-map.spec.ts`)
- [x] Human approval recorded

## Design approval

Status: APPROVED
Approved by: founder, 2026-12-05
Approval notes: Canvas direction from `docs/design/flows/f07-canvas`, "good now implement".
ADR-0216 additions (executed approvals, run history, month spend, "Give <agent> a task") were
requested by the founder on 2026-12-05 and reuse the approved Canvas tokens and the existing
form components. After seeing them running (signed in as Alice), the founder told the team to
close every open item including this approval ("you do all those open items", 2026-12-05).
