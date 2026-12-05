# ADR-0215: Canvas map

- **Status:** Accepted (amended by ADR-0216: executed approvals, agent run history, month spend
  and "Give <agent> a task")
- **Date:** 2026-12-05
- **Source:** `docs/design/flows/f07-canvas` (founder approved "good now implement" on
  2026-12-05); spec `docs/design/canvas-map.md`

## Context

The founder wants one view of the whole company: objective, project, applications, the team,
the work and the latest run, with the relations between them (holds, works on, waits on,
produced). Every existing page is a list or a record. The map must use existing endpoints only,
must not replace or change existing pages, and must not duplicate their mutation forms.

## Decision

1. **A new route, `/t/[tenantId]/map`.** Existing pages and the default landing page are
   unchanged. "Map" is added to the rail and the phone tab bar.
2. **Selection is URL-addressed.** `?node=<key>` where key is `company`, `team`, `work`,
   `approvals`, `project`, `objective` or `agent:|task:|run:|app:|person:<uuid>` (validated by
   `NODE_KEY`). Selecting is a soft navigation (`<Link scroll={false}>`), so direct links,
   refresh and Back work and the client keeps its camera.
3. **The inspector is server-rendered.** `page.tsx` reads the data as the caller through
   `api()` with the contracts schemas and passes the inspector to the client `CanvasMap` as
   `children`. The client owns only camera, layers and sheet state.
4. **Layout is a pure function.** `components/map/layout.ts` (`layoutMap`) turns a plain
   `MapInput` into nodes, frames, lanes and edges deterministically; it is unit-tested.
5. **Read-only.** The inspector links to the full pages ("Open full page", "Review this task")
   for every action.

## Consequences

- No backend change; some facts are approximated or omitted where endpoints are missing
  (approval executed count, per-agent run history beyond the project's last 20 runs, monthly
  spend, application status only via deployment items in the caller's queue).
- A page load makes several reads (company, projects, objectives, agents, policy, queue,
  dashboard, tasks, applications, approvals, members); a map-specific read model would cut this
  if it becomes slow.
- Four canvas tokens join the design tokens; the rest reuses Panes.
- Removing the map is deleting the route, `components/map/`, the nav entries and the CSS section.
