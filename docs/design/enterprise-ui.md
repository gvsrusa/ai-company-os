# Enterprise UI — interaction patterns, feedback, type and colour (app-wide)

Status: APPROVED
Owner: founder (approval), engineering (draft)
Platform: web
Last reviewed: 2026-11-23

Scope: every screen under `apps/web/src/app/t/[tenantId]/`. This is a discovery brief and a
phased plan. It contains no visual design yet; directions and mockups are the next step
(`/design-direction`) and need separate approval.

Trigger: founder feedback, 2026-11-23 — "not enterprise grade: no modals, no drawers, no
navigation, no tabs, no proper error messages; typography and colour combination not good."

Evidence: code counts run on 2026-11-23; an independent `ux-strategist` read of the code the same
day (not read by it: objective, change-request, proposal and design-system detail pages; the
portfolio, requests, catalog, blueprints and design-systems section pages). Nothing was run in a
browser for this brief. No interviews or analytics exist; the persona is an **assumption** from
the PRD.

## What the code shows

| Founder's point       | Finding                                                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No modals or drawers  | 0 `<dialog>` in `apps/web/src`. Forms are 26 `<details>` blocks, `:target` reveals, or always open                                                                                                                                                                                   |
| No tabs               | 0 `role="tab"`. Task page has 9 stacked sections; AI employees, Integrations, Application are long mixed pages                                                                                                                                                                       |
| No navigation         | One-level breadcrumb on 4 page types; 8 detail pages have a bare parent link; sidebar knows its place only on project and task (`components/rail.tsx:138`); no search or jump; page titles are static ("Task")                                                                       |
| No proper errors      | Raw API `detail` at the top of the form (`server/forms.ts:50`); a read 403 lands on "Something went wrong" (`server/data.ts:18` → `app/error.tsx:12`); no tenant-level `error.tsx`, `not-found.tsx` or `loading.tsx`; success notice disappears when the action removes its own form |
| Typography and colour | One family at 1rem everywhere, no type scale. 12 tokens: one accent, one error colour, no success/warning/info, no neutral scale, no elevation. No icons                                                                                                                             |
| (not raised)          | Irreversible actions run on one click: execute approved merge, promote/abandon deployment, revoke connection or subscription, invalidate knowledge. Only 4 actions confirm, by pressing the same button twice with no cancel (`components/action-form.tsx:79`)                       |

`DESIGN_SYSTEM.md` currently forbids the fix: "no decorative cards, gradients, shadows or icon
badges", "do not invent new tokens", "motion: none". This work therefore starts with a
design-system revision, not page edits.

## User and job to be done

- Primary user: technical solo founder, usually owner and only human (assumption).
- Situation: reviews what agents did, decides approvals, sets up employees and integrations.
- Primary task: decide the waiting item and trust that the decision happened.
- Secondary: create and edit records without losing the list; move between a company's records.
- Constraints: no fake data; tenant isolation and authority unchanged (UI only); auditor sees no
  write controls; a11y results already achieved must hold; forms keep working through server
  actions.

## Journey (target)

List → open row (peek drawer or page) → act in a dialog or drawer → toast confirms → list is
still there, updated. Errors appear next to their cause; a stale version always offers "reload
and reapply"; permission denied and not-found keep the sidebar and say where to go.

## Pattern rules

- **Modal dialog**: short focused task, 5 fields or fewer, or a confirmation.
- **Side drawer**: longer create/edit, or a row peek, where the list must stay visible.
- **Inline**: the page's primary decision (task review, approval decision).
- **Tabs**: a record or section with 4+ distinct regions. URL-backed, so links and back work.
- **Toast**: success of an action whose form or row is gone. Never the only place for an error.
- **Confirm dialog**: every irreversible action; names the object; Cancel is the default focus.

Where each applies (from the strategist's table; file:line in the hand-back, re-verify at spec time):

| Screen                                                                                                 | Becomes |
| ------------------------------------------------------------------------------------------------------ | ------- |
| Org home: new company, invite, design roles                                                            | Modal   |
| Company home: new project/objective/department, edit company/department                                | Modal   |
| Project: new requirement; Task: dependency, reviewer, merge request                                    | Modal   |
| Approval policy; report incident; on-call; secrets add/replace; new pool (one-time token acknowledged) | Modal   |
| Project: new task, new design brief                                                                    | Drawer  |
| AI employees: new/edit employee, execution policy, endpoints                                           | Drawer  |
| Integrations: three create forms; Knowledge: edit, record                                              | Drawer  |
| Application/interface/design: new interface, data asset, publish, concept                              | Drawer  |
| Task review decision (moved to the top), approval decision                                             | Inline  |

Tabs: Task (Overview+decision · Runs · Dependencies · Evidence · History); Application
(Interfaces · Dependencies · Repositories · Releases · Data · Access); AI employees (Employees ·
Execution policy · Approval policies · Endpoints); Integrations (Connections · Subscriptions);
Incidents (Signals · Ownership · Attestations · Settings); Operations (Health · Usage · Audit).
Run, signal and requirement stay single-page.

Row peek drawers: approvals list, project task rows, open signals, recent failures → run,
deployments.

## States

- Loading: tenant-level `loading.tsx` skeleton inside the shell; pending state on submit buttons.
- Empty: existing first-create rule stays (open form replaces the empty list).
- Validation: inline per field, focus to first error (exists); unknown validator text mapped to
  plain language instead of passed through (`components/messages.ts:38`).
- API error: mapped by stable `code` to plain language, shown beside the submit, focus moved.
- Stale version (412): one component, one behaviour, on every action that sends If-Match
  (today only `admin-actions.ts` maps it).
- Permission denied: a page inside the shell naming the role needed; hidden regions say why
  (audit trail is silently hidden for members today).
- Not found / network: tenant-level pages that keep the sidebar; typed input preserved on failure.
- Destructive: confirm dialog as above.
- Long content: drawers scroll internally with a fixed action footer; tabs scroll in one row.

## Visual direction

**Foundation: B (shadcn/ui on Base UI + Tailwind v4), chosen by the founder on 2026-11-23.**
This selects the component foundation only. The visual direction below is not yet chosen, and
neither choice approves implementation.

Rendered PNGs of the mockups are not kept in the repository. Open the HTML files directly, or
run `node docs/design/enterprise-ui-mockups/render.mjs` to write the Ledger views to
`enterprise-ui-mockups/ledger/` (git-ignored). The three-direction contact sheet was a one-off
render; `task.html?dir=console` and `?dir=desk` still show the other two directions.

### Three directions (mocked 2026-11-23, Ledger chosen)

Mockups: `enterprise-ui-mockups/task.html` + `mock.css` (`?dir=ledger|console|desk`,
`&theme=dark`, `&show=toast|sheet|dialog`); overview in `enterprise-ui-mockups/contact-sheet.png`.
Each direction is rendered on the task page as: page with toast at 1440 light, page at 1440
dark, page at 375 light, run-peek drawer at 1440, confirm dialog with stale-version alert and
field error at 1440 light and 375 dark (18 PNGs, `<dir>-<view>.png`). Rendered in Chromium; no
horizontal scroll in any of the 18. The mockups are hand-written CSS imitating stock shadcn
components, not Tailwind, and their copy is illustrative (the "Reason" field and "Request
changes" button are not confirmed product behaviour). Contrast was **not measured** and axe was
not run on them. Ideation by the `visual-designer` subagent; all three break the current
`DESIGN_SYSTEM.md` bans on icons, shadows and new tokens, which is the point of the revision.

In all three the review decision sits above the content on the task page and errors appear
inline, never only in a toast.

|             | **Ledger**                                                         | **Console**                                                                                           | **Desk**                                                                                                 |
| ----------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Character   | Calm, bordered, conventional SaaS                                  | Dense monochrome operator tool                                                                        | Warm, roomy, card-based                                                                                  |
| Shell       | Inset sidebar with labels; top bar with breadcrumb and ⌘K search   | 48 px icon rail; slim 40 px bar, search centred                                                       | Floating sidebar card; no top bar, breadcrumb in the page                                                |
| Type        | Inter, 14 px body, 24 px h1                                        | Geist + Geist Mono, 13 px body, 20 px h1                                                              | IBM Plex Sans, 15 px body, 28 px h1                                                                      |
| Colour      | Zinc neutrals, indigo primary `#4338CA`                            | Neutral greys, black/white primary; colour only for state                                             | Stone neutrals, teal primary `#0F5F5A`                                                                   |
| Shape       | 8 px radius, borders, shadow on overlays only, 40 px rows          | 4 px radius, hairlines, 32 px rows                                                                    | 12 px radius, soft shadows, 48 px rows, pill buttons                                                     |
| Tabs        | Underline                                                          | Segmented                                                                                             | Pills                                                                                                    |
| Decision    | Bordered card, amber left edge                                     | Compact bar under the tabs                                                                            | Tinted hero card, large buttons                                                                          |
| Overlays    | Centred dialog, 480 px right drawer, toast bottom right            | Drawer-first, toast bottom centre                                                                     | Dialog-first, toast top right                                                                            |
| Cost / risk | Lowest migration risk (closest to stock blocks); least distinctive | 13 px text and 32 px rows put the existing accessibility results at risk; icon-only rail hides labels | Lowest density; keeps the grey-and-teal character already rejected; amber "In review" reads close to red |

Recommendation: **Ledger**. It changes both things named in the feedback (a real type scale at
14 px; indigo on zinc with success/warning/info/destructive) and maps most directly onto stock
shadcn sidebar, breadcrumb, command and table blocks. Console's monospace treatment of
timestamps, versions and run states can be borrowed into it for identity.

Open at mock level: the muted text colour on muted backgrounds needs measuring in every
direction before approval; the 375 px view of Console's table clips its fourth column.

Chosen direction: **Ledger**, selected by the founder on 2026-11-23. This approves the
direction only; the detailed mockups below still need visual sign-off, and nothing is
implemented.

### Ledger — detailed mockups (awaiting visual approval)

Source: `enterprise-ui-mockups/task.html`, `company.html`, `agents.html` (+ `shell.js`,
`mock.css`); states by query (`?show=toast|sheet|dialog`, `?state=empty`, `?role=auditor`,
`?theme=dark`). Renders: `enterprise-ui-mockups/ledger/` — 37 views, overview in
`ledger/contact-sheet.png`, produced by `node docs/design/enterprise-ui-mockups/render.mjs`.

| Screen       | Views                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Task         | page at 1440 / 768 / 375 light, 1440 / 375 dark, 720×450 (200 % zoom); toast; run-peek drawer at 1440 and 375; cancel dialog with stale-version alert and field error at 1440 light and 375 dark |
| Company home | same six page views; New project dialog at 1440 and 375; success toast; empty at 1440 and 375; read-only (auditor) at 1440 and 375                                                               |
| AI employees | same six page views; Edit employee drawer at 1440 light, 1440 dark and 375; Retire confirm at 1440 light and 375 dark; toast; read-only at 1440                                                  |

Checked by the render script on 2026-11-23, all 37 views: no horizontal page scroll and axe-core
(`@axe-core/playwright` 4.14.0; WCAG 2.0–2.2 A/AA) reports 0 violations. These are checks of the
mockups, not of the app. Keyboard behaviour, focus trap and focus return are not exercised by
static mockups.

Decisions shown:

- Shell: labelled sidebar on the canvas colour; content is one bordered, rounded surface; top bar
  with sidebar toggle, full breadcrumb and a "Search or jump to… ⌘K" field. Below 1024 px the
  sidebar is hidden behind the toggle, the breadcrumb shows only the current page and search is
  an icon button. Company sections keep the approved five plus "More sections".
- Type: Inter, 14 px body (0.875rem), 24 px h1, 18 px h2, 12 px table headers and labels;
  weights 400/500/600; monospace for versions, timestamps and model names.
- Colour: zinc neutrals; indigo primary `#4338CA` (light) / `#818CF8` (dark); destructive
  `#B91C1C` / `#F87171`; info `#1D4ED8` / `#60A5FA`. Success and warning in light were darkened
  from the first sketch to `#166534` and `#92400E` because the originals measured 4.45:1 on
  their tinted badges; dark stays `#4ADE80` / `#FBBF24`.
- Shape: 8 px radius (6 px controls), 1 px borders, shadow on dialog, drawer and toast only;
  40 px table rows; controls 36 px, 44 px below 1024 px.
- Status is a badge with an icon and a word, never colour alone.
- Task: review decision card above the tabs with Accept work (primary), Request changes, Cancel
  task (destructive outline); underline tabs with counts.
- Company home: Waiting for you (amber left edge, a Review button per row) → Projects table →
  Objectives and Departments. New project opens a dialog. Empty state is a centred message with
  one "Create the first project" button — this replaces the current rule that an open form
  stands in for the empty list. Auditor: no buttons, no attention block, a read-only note.
- AI employees: four tabs (Employees · Execution policy · Approval policies · Model endpoints);
  an Edit button per row opens a 480 px right drawer with the real form fields (Status; Models,
  preferred first; Department; Reports to; Design role) and a fixed footer. Retire moves out of
  the Status select to its own button and a confirm dialog.
- Toast: bottom right, success only, dismissible.

Not shown, to settle before or during implementation: the other tabs' content; the command
palette's open state; the sidebar's mobile open state; loading skeletons; the permission-denied
and not-found pages. At 375 px the AI employees table scrolls sideways inside its panel to reach
Model, Status and Edit — stacking rows as cards there is an open choice.

### Foundation options considered

- **A — Native platform, no dependency.** `<dialog>` for modal and drawer, Popover API for
  menus, link tabs, our CSS. Smallest diff. We still design every component's look ourselves,
  which is what has not landed twice.
- **B — shadcn/ui (Base UI) + Tailwind v4.** Copy-in open-source components with their visual
  design: sidebar, dialog, sheet, tabs, toast, command palette, data table, field. Largest
  migration: replaces most of the 1,435-line `globals.css`, touches all pages and e2e selectors,
  adds Tailwind and several pinned dependencies, needs an ADR.
- **C — Base UI headless + our CSS.** Library behaviour and accessibility, our styling. Middle
  cost; the look is still ours to invent.
- Recommendation: **B**. The request is to adopt a proven open-source design rather than invent
  one, and B is the only option that brings the look as well as the behaviour. A is the fallback
  if adding Tailwind is unacceptable.

Type and colour candidates to mock (not chosen): a UI type scale with a denser body size in rem;
Inter or Geist against the current Atkinson Hyperlegible; a 12-step neutral scale plus
success / warning / info / danger pairs; two elevation levels for overlays only; one icon set
(Lucide). Every pair measured for WCAG AA in both schemes.

References and what to borrow:

- https://mobbin.com/glossary/drawer — drawer for secondary or supplementary content, dialog
  when the user must respond before continuing. Borrowed as the pattern rules above.
- Mobbin's explore pages (tabs, side navigation, dashboards) expose app names only without an
  account; no screens were studied or stored. A founder login would be needed to go further.
- https://ui.shadcn.com — component set and blocks; changelog shows Base UI as default, Tailwind
  v4, React 19 (read 2026-11-23).
- https://base-ui.com — v1.9.0, 2026-10-09; Dialog, Drawer, Tabs, Toast, Menu, Popover,
  Combobox, Select, Tooltip, Field.
- Licences per the GitHub API on 2026-11-23: shadcn/ui, Base UI, Tailwind CSS, Sonner MIT;
  Inter and Geist OFL-1.1. Lucide reports no standard identifier and IBM Plex was not checked —
  read both licence files before install. Only openly licensed work is copied; no
  proprietary product's identity or assets.

## Plan

Each phase is its own spec/approval and its own PR. Phases 2–3 fix behaviour and are worth doing
under any visual direction.

0. **Decide the foundation** (A/B/C). ADR in `docs/architecture/adr/`. Verify licences; pin
   exact versions at least 14 days old.
1. **Design-system revision.** Directions and mockups, founder visual approval, then update
   `DESIGN_SYSTEM.md` (tokens, type scale, elevation, icons, motion, the pattern rules above).
2. **Primitives.** Dialog, drawer, confirm dialog, tabs, toast, breadcrumb, menu, skeleton,
   error/empty/denied pages; tenant-level `error.tsx`, `not-found.tsx`, `loading.tsx`.
3. **Feedback and safety.** Confirm dialogs on every irreversible action; toasts for success;
   one stale-version component on all If-Match actions; error-code-to-message map; 403 handled
   inside the shell.
4. **Forms into modals and drawers** per the table, one section per PR.
5. **Tabs** on the six pages; task decision moved to the top.
6. **Navigation.** Full breadcrumb trail and sidebar place on every page; real page titles;
   command palette for jump-to. UUID-paste fields become pickers.
7. **Row peek drawers** on the five lists.
8. **Verification** per phase: Playwright at 375 / 768 / 1440, keyboard, focus trap and return,
   contrast, 200 % zoom, axe, then `/ux-audit`. Negative tests where a control is role-gated.

## Open questions

- Foundation A, B or C?
- Is Atkinson Hyperlegible kept, or replaced?
- Command palette: jump among already-loaded records only, or a new search endpoint (API change,
  separate decision)?
- Do the unread pages (objective, change request, proposal, design system, portfolio, requests,
  catalog, blueprints) follow the same rules? To be inventoried before phase 4.
- Is a Mobbin login available for reference study?

## Accessibility

- Dialogs and drawers: focus trapped, Esc closes, focus returns to the trigger, labelled by
  their heading; background inert.
- Tabs: arrow-key roving focus if `role="tablist"`, or plain links with `aria-current` if
  route-backed (decide in phase 2).
- Toasts: `role="status"`, no auto-dismiss for errors, never the sole carrier of an error.
- Any smaller type stays in rem and holds AA contrast; state never by colour alone; icons have
  text labels or accessible names.
- Motion only on overlays and removed under `prefers-reduced-motion`.

## Acceptance criteria

- [ ] No create/edit form is open by default except empty-state first create
- [ ] Every action in "Feedback and safety" asks for confirmation; Cancel leaves data unchanged
- [ ] Every server action ends in a visible success or error message that survives its form or
      row being removed
- [ ] A 412 on any action shows the same stale-version notice with reload
- [ ] 403, 404 and thrown errors under `/t/[tenantId]` render inside the sidebar shell
- [ ] No raw API `detail` or validator text reaches the user; every `code` has a message
- [ ] Every page under `/t/[tenantId]` has a full breadcrumb, a sidebar location and a
      record-specific title
- [ ] The task review decision is in the first viewport at 1440×900 and 375×812
- [ ] Keyboard: open, operate and close every dialog, drawer, tab set and menu; focus returns
- [ ] axe 0 violations, no horizontal page scroll at 375 / 768 / 1440, light and dark, 200 % zoom
- [ ] Auditor sees no write controls in any dialog, drawer or menu
- [ ] Browser screenshot evidence of the running app
- [ ] Human approval recorded

## Implementation status

Built and verified on 2026-11-23 in two slices: the foundation, shell and three reference
screens, then every remaining screen under `/t/<organization>/`. Evidence, both independent
audits, the deviations from the mockups and what is still open are in
`enterprise-ui-implemented/README.md`. Not built: sidebar collapse, the command palette and
row-peek drawers (plan phases 6–7), so the acceptance criteria that depend on them are not met.

## Design approval

Status: APPROVED
Foundation chosen by: founder, 2026-11-23 — B (shadcn/ui on Base UI + Tailwind v4)
Direction approved by: founder, 2026-11-23 — Ledger
Visual design approved by: founder, 2026-11-23 ("approved.")
Approval notes: the 37 Ledger mockups accepted as drawn, including the darkened light-mode
success/warning colours, the centred empty state and Retire as its own confirmed action. Not
covered by this approval (not mocked): other tabs' content, command palette open, mobile sidebar
open, loading skeletons, permission-denied and not-found pages, and the 375 px table-versus-cards
choice.
