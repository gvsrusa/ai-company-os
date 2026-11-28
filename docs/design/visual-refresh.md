# Visual refresh — shell, org home, company home, approvals

> **Evidence moved to git history (2026-11-28).** The mockups and screenshots this document cites (`audit-2026-11-21/`, `visual-refresh-*/`, `project-workspace-*/`) show a look that has since been replaced (ADR-0049, `enterprise-redesign.md`) and were removed from the working tree. Read them at commit `6ecb43a`, e.g. `git show 6ecb43a:docs/design/visual-refresh-implemented/README.md`.

Status: APPROVED
Owner: founder (approval), engineering (draft)
Platform: web
Last reviewed: 2026-11-22

Scope: the screens that still use the pre-redesign pattern (equal cards, always-open forms,
12 flat tabs). The project workspace (`project-workspace.md`, APPROVED) is the baseline and is
not redesigned here. Evidence for the problems: `audit-2026-11-21/README.md` (F2–F4) and an
independent `ux-strategist` read of the code on 2026-11-22. No interviews or analytics exist;
the persona and job ranking are **assumptions** drawn from the PRD and the audit.

## User and job to be done

- Primary user: technical solo founder, usually the owner and only human (assumption).
- Situation: returns to see what agents did and what is waiting on them.
- Primary task / outcome: find and decide what needs them (approvals, failed runs, blocked work).
- Secondary tasks: reach a company or project in one or two clicks; check health and cost;
  occasional set-up (invite, roles, departments, edit company).
- Risks and constraints: no fake data — every count must come from the API; existing tokens
  only (`DESIGN_SYSTEM.md`); one dominant action per screen; version/conflict notice stays
  wherever editing happens; auditor sees no write controls; a11y results already achieved
  (`project-workspace-implemented/README.md`) must hold.

## Problems to solve (code evidence)

1. No "needs me" signal on the way in: rail links carry no counts
   (`apps/web/src/components/rail.tsx`), org home is a companies table plus admin forms
   (`apps/web/src/app/t/[tenantId]/page.tsx`).
2. Always-open admin forms dominate org home and company home
   (`t/[tenantId]/page.tsx`, `c/[companyId]/page.tsx`).
3. Company home order is Objectives, Departments, Projects, forms — projects come third.
4. Twelve flat company tabs (`components/catalog-bits.tsx`), five wrapped rows at 375 px, and
   the title sits above the tabs on some pages and below on others.
5. Approvals opens with a four-line policy paragraph; Operations has six equal sections with
   failures nested and raw action codes.

Problems 1–4 are structural. A reskin alone would leave the same long scroll.

## Journey

Sign in → org home shows what is waiting → open the item → decide → back, count drops.
Or: org home → company → Projects (first region) → project workspace.
Recoverable errors: stale version on edit (existing conflict notice), validation (existing
plain-language messages), permission denied (read-only note, no write controls).

## Information hierarchy (company home)

1. Must notice: items needing this user in this company (only if any exist).
2. Must understand: projects with open/blocked task counts and state.
3. Must act: New project (one primary button); everything else is a text link or lives in Settings.

## States

- Default: as mocked.
- Loading: server-rendered; N/A beyond the existing route loading behaviour.
- Empty: no projects → the open "Create the first project" form replaces the list and the
  header button is hidden (same rule as the project workspace). No attention region when zero.
- Validation error / stale version: existing patterns, unchanged.
- Permission denial (auditor/member): no New project, no "New objective/department" links,
  read-only note in the header.
- Long content: names wrap; counts and tags do not; rows stack below 760 px.
- Destructive confirmation: N/A (no destructive action on these screens).
- Offline / network error: existing `error.tsx`.

## Visual direction

Mockups (real HTML using the app's `globals.css` tokens, rendered in Chromium at 1440×900 and
375 wide): `visual-refresh-mockups/`. Sample content is illustrative mockup copy.

- **Direction A — Tidy workbench.** Keeps today's dark top bar, rail and cards-on-grey. Adds
  rail counts, four grouped tabs (Overview · Build · Operate · Settings), Projects first as
  one-line rows, forms behind a button/links. No new tokens or components.
  `a-company-1440.png`, `a-company-375.png`.
  Tradeoff: smallest change and lowest risk, but it will still look like the current app.
- **Direction B — Sidebar workspace.** Removes the top bar. The sidebar holds the organisation
  switcher, Home/Approvals/Operations with counts, a company tree whose open company lists its
  most-used sections, and the account at the bottom. Content is one continuous surface:
  sections separated by rules and small-caps labels instead of boxes; the attention block is
  the only boxed element. Sidebar rows are 36 px with a mouse and 44 px on touch.
  `b-company-1440.png`, `b-company-1440-dark.png`, `b-company-375.png`.
  Tradeoff: biggest perceived upgrade and it removes the 12-tab row entirely, but it touches
  the shell on every page and needs a decision on which sections sit under "More".
- **Direction C — Top-bar console.** No sidebar. Breadcrumb switchers (organisation / company)
  in a light top bar, grouped tabs under it, a row of four real counts, then projects on the
  left and attention/objectives/departments in a right column.
  `c-company-1440.png`, `c-company-375.png`.
  Tradeoff: widest content area and a familiar pattern, but the count tiles duplicate numbers
  shown in the rows, the right column pushes Departments below the fold, switching company
  takes a menu instead of one click, and at 375 px projects start lowest of the three (478 px).
- Chosen direction: **B — Sidebar workspace**, selected by the founder on 2026-11-22. This
  approves the direction only; the detailed mockups below still need visual sign-off.
- Recommendation: **B**. It is the only one that changes how the product feels while also
  fixing problems 1, 3 and 4 in the shell rather than page by page. A is the fallback if the
  shell change is too large for now; C is not recommended.
- Reference screenshots / links and what to borrow (studied on Mobbin's public explore pages,
  2026-11-22; no screenshots stored here — we have no licence to redistribute them):
  - https://mobbin.com/explore/web/ui-elements/side-navigation — Plane, Notion, Jasper,
    Databricks: workspace switcher at the top of a light sidebar, short labelled groups, the
    account at the bottom, no separate top bar. Borrowed in B.
  - Same page — Better Stack, Front: dense one-line rows with a status label and right-aligned
    time. Borrowed for the project rows in all three.
  - https://mobbin.com/explore/web/app-categories/project-management-dashboard — Jira summary,
    Plane "Your work": a strip of counts above lists. Borrowed in C (text counts only).
  - Same page — Asana home "My priorities": the personal queue leads the page. Borrowed as the
    attention block in B and C.
  - Not borrowed: charts, donuts, sparklines, avatars, greeting banners, icons — nothing in the
    API backs them, and `DESIGN_SYSTEM.md` bans decoration without a task.
- Typography, tokens, spacing, and components: existing tokens only; Atkinson Hyperlegible;
  existing `.btn`, `.tag`, `.version-badge`, attention list. B adds one pattern (rule-separated
  section with a small-caps label) and reuses `--teal-wash` for the current sidebar item.
- Navigation and gestures: links only, no drag or hover-only controls. `aria-current="page"`
  on the current item and `"location"` on its parent.
- Responsive: below 1024 px the sidebar/rail becomes the existing Menu disclosure; rows stack
  below 760 px; tabs (A, C) scroll in one row.

Measured in the mockups (top of the Projects heading): A 252 / 280 px, B 345 / 534 px,
C 323 / 478 px (1440 / 375). B and C are lower because the three-item attention block comes
first; with nothing waiting, B is about 130 / 150 px. No horizontal scroll in any of the six.

## Direction B — detailed mockups (approved 2026-11-23)

Source: `visual-refresh-mockups/b-home.html`, `b-company.html`, `b-approvals.html` (+ `shell.js`,
`refresh.css`); states by query (`?state=empty`, `?role=auditor`, `?more=open`, `?menu=open`).
Renders: `visual-refresh-mockups/b/` — 30 views: three screens × populated / empty / read-only at
1440 and 375, populated at 768, dark at 1440 and 375, plus sidebar "More sections" open, Menu
open at 375 and 720×450 (200 % zoom equivalent). In all 30: no horizontal scroll and axe-core
4.10.2 (WCAG 2.0–2.2 A/AA) reports 0 violations. These are mockup checks, not checks of the app.

Unlike the direction sketch (`b-company-1440.png`), these use only fields the API returns today:

| Element                                                    | Source                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| "N waiting for you" in the sidebar, org home list          | `GET /v1/tenants/:id/approvals`, items with `canDecide`    |
| "Waiting for you" on company home                          | same list filtered by the item's `companyId`               |
| Project rows: name, linked objective, status, last changed | `ProjectPage` + `ObjectiveList` already loaded by the page |
| Objective rows: "N projects"                               | counted from the loaded projects' `objectiveId`            |
| Department rows: manager                                   | `DepartmentList.managerUserId` + `loadPeople`              |
| People rows                                                | `loadPeople`                                               |

Dropped from the sketch because nothing backs them: open/blocked task counts per project, the
failed-run row and the "1 failed run" sidebar count. Adding them needs an API change and is a
separate decision.

Decisions shown in the mockups:

- Shell: no top bar. Sidebar = organisation box (name, role, switch), Home / Approvals /
  Operations, Companies, account at the bottom. Rows 36 px (44 px on touch and below 1024 px).
  Below 1024 px it is the existing Menu disclosure showing the current place.
- Company sections: five in the sidebar under the open company (Overview, AI employees,
  Knowledge, Cross-team requests, Incidents); the other seven under a "More sections"
  disclosure that opens itself when the current page is inside it. The 12-tab row is removed.
- Org home ("Home"): Waiting for you → Companies → People. Invite and design-role forms open
  from links instead of sitting open. New company is a secondary button; with no companies the
  "Create the first company" form is open instead.
- Company home: Waiting for you (only when non-empty) → Projects → Objectives and Departments
  side by side. One primary button, New project. Edit company moves to a link in the header
  (form with the version notice on its own disclosure). URL name and Version columns removed
  from lists.
- Approvals: one-sentence intro, policy text behind "How approvals work", rows with a Company
  column.
- Read-only (auditor): no buttons, links to forms or attention block; a read-only note in the header.

Would change at implementation (not started): `apps/web/src/components/chrome.tsx`, `rail.tsx`,
`catalog-bits.tsx` (company section list), `app/t/[tenantId]/layout.tsx` (approvals count),
the three pages, `globals.css`, `DESIGN_SYSTEM.md` (ruled-section pattern, sidebar), e2e
selectors that rely on the top bar or tabs.

## Open questions

- Is the split of company sections right (five visible, seven under "More sections")?
- Tab groups (A, C). Draft: Build = Portfolio, Find an API, Knowledge, Design systems,
  Blueprints; Operate = AI employees, Cross-team requests, Incidents, Worker pools;
  Settings = Integrations, Secrets, company details.
- Task counts and failed runs per project/company are not in the API (see the table above).
- Where organisation admin (invite, roles) lives: draft is collapsed disclosures low on org home.

## Accessibility

- Accessible names and roles: `nav` landmarks labelled Workspace / Companies / Company
  sections; counts are part of the link name ("Approvals, 2 waiting").
- Focus/navigation order: skip link → menu or sidebar → main; primary button before lists.
- Text scaling / contrast: 1rem body retained; small-caps labels 0.8rem in `--slate` on
  `--paper` (to be measured); state never by colour alone ("2 blocked" is bold text).
- Input and error announcements: unchanged existing form patterns.

## Acceptance criteria

- [ ] Rail/sidebar and org home show the waiting-for-you count from real data; zero reads as text
- [ ] At 375×812 the h1 and first content region start at or above 400 px on org, company,
      approvals and operations
- [ ] At most one form open by default per screen (except empty-state first create)
- [ ] Company home shows Projects in the first viewport at 1440×900 with three projects
- [ ] Company navigation has seven or fewer top-level items, same order on all 12 pages
- [ ] axe 0 violations, no horizontal scroll at 375 / 768 / 1440, light and dark, 200 % zoom
- [ ] No new token values without a `DESIGN_SYSTEM.md` entry; auditor sees no write controls
- [ ] Browser screenshot evidence of the running app
- [ ] Human approval recorded

## Design approval

Status: APPROVED
Direction approved by: founder, 2026-11-22 — Direction B "Sidebar workspace"
Visual design approved by: founder, 2026-11-23 ("yes approved")
Approval notes: detailed Direction B mockups accepted as drawn, including five company sections
visible and seven under "More sections". Task counts and failed runs stay out (no API).
