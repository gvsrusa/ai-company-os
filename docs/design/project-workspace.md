# Project workspace (`/t/:tenantId/p/:projectId`)

> **Evidence moved to git history (2026-11-28).** The mockups and screenshots this document cites (`audit-2026-11-21/`, `visual-refresh-*/`, `project-workspace-*/`) show a look that has since been replaced (ADR-0049, `enterprise-redesign.md`) and were removed from the working tree. Read them at commit `6ecb43a`, e.g. `git show 6ecb43a:docs/design/visual-refresh-implemented/README.md` (removed 2026-12-05; see git history).

Status: APPROVED
Owner: founder (approval) · drafted by Claude
Platform: web (Next.js `apps/web`), 375 / 768 / 1024 / 1440 px, light + dark
Last reviewed: 2026-11-21

Evidence (before): `docs/design/audit-2026-11-21/` and its `README.md`.
Mockups (proposed): `docs/design/project-workspace-mockups/` — `index.html` renders with the app's
real `globals.css` plus `mockup.css` (the proposed CSS additions). Serve the repo root
(`python3 -m http.server 4173`) and open
`http://127.0.0.1:4173/docs/design/project-workspace-mockups/index.html?state=populated|empty&role=owner|auditor&form=error`.
Mockup copy (task names, counts) is illustrative only.
Visual review contact sheet: `docs/design/project-workspace-mockups/contact-sheet.png`
(source `contact-sheet.html`). Capture + checks script: run on request; results below.

## Why this screen

Measured on a fresh project (audit F1, F3, F4, F5):

- 14 equally weighted `h2` cards, 13 empty; "At a glance" repeats blocked/review/request counts.
- `Create task` at y = 3509 px of 3608 at 375 px; 21 Tab stops before the first task field.
- Rail has no `aria-current` on this page; title at ~400 px on a phone; raw Zod messages.

## User and job to be done

- Primary user: technical solo founder (PRD §1); also members and read-only auditors.
- Situation: (a) just created the project, (b) returning to see what needs a decision.
- Primary task / outcome: (a) define the first task; (b) act on anything waiting on _me_.
- Secondary: objective, requirements, design, agent activity, requests made, timeline.
- Constraints: no fake activity; web never imports authz (role hints only, API enforces);
  every item comes from existing endpoints (`/v1/projects/:id/dashboard`, `/tasks`, …).

## Journey

Entry (rail / company page / approvals link) → header: where am I, New task → "Needs your
attention" (if any) → act → feedback (task appears in Active tasks, version stamp) → task page.
Recovery: field-level plain-language validation; stale-version conflict unchanged; error boundary.

## Approved direction: A "Attention first" — refined (direction approved 2026-11-21; visuals pending)

### Founder decisions (2026-11-21)

1. Rail approvals count: **deferred**. No extra API call per tenant page; revisit with a cached,
   centralised attention-count mechanism.
2. Rail collapses **below 1024 px** (was 760) on every tenant page.
3. Rotated version stamp replaced by a small horizontal badge in the meta line.

### Visual refinements requested 2026-11-21 (mockups updated)

4. Empty project: header New task hidden; the open "Create the first task" form is the primary action.
5. 375 px: "Needs your attention" compacted so Active tasks begins in the first screen.
6. Desktop (all widths): Failed and Blocked tasks easier to scan, by order, text and weight — not
   colour alone.

### 1. Header and primary action

- Breadcrumb `Acme › Projects` above the title on every record page (consistent title placement).
- `h1` → meta line `Active · [Version 3] · Objective <link>` → description as lede.
- Version badge: 0.8 rem text, `--slate` on `--line` 1 px pill, no rotation, no colour; title
  text explains "Record version. Edits must start from the latest version."
- Primary action depends on project state and permission:
  | Can create tasks (`canCreateProjects`) | Project   | Header                                                                                                | Below header                                                                |
  | -------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
  | yes                                    | has tasks | **New task** button (only filled button; full row under 760 px)                                       | composer hidden until New task targets `#new-task` (`:target`, no JS)       |
  | yes                                    | no tasks  | _no_ New task button; no empty actions row rendered                                                   | composer **open**: "Create the first task" + one sentence on what a task is |
  | no (auditor)                           | any       | no button; muted note "You have read-only access (Auditor). Owners, admins and members create tasks." | no composer                                                                 |

### 2. Needs your attention (only items the signed-in user can act on)

Each row is **one link** (whole row is the target) containing: kind label (text) · title ·
**Owner** · **Status** (actual state + age) · action label naming the next step ("Review task",
"Open task", "Plan request").

- ≥ 761 px: action label rendered as a secondary button at the row's right; all items shown.
- ≤ 760 px: action label becomes trailing link text ("Review task ›"); rows tighter (1 rem card
  padding, 0.9 rem facts); **first 2 items shown**, the rest behind a "Show N more" row (native
  `<details>`, ≥ 44 px) directly below them. The heading count always states the full total.
- Order: items owned by you first, then this team; within each, oldest waiting first.
  | Item                                                                                              | Source                            | Shown when                                                                                | Owner text                                 | Status text                                  |
  | ------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------- |
  | Review                                                                                            | `pendingReviews[]`                | role ≠ auditor, `reviewerUserId` = me or null, and `createdBy` ≠ me (never your own work) | "you, the named reviewer" / "any reviewer" | "in review for <age>"                        |
  | Failed run / blocked                                                                              | `blockers[].reasons[]`            | reason `owner` = me, or `owner.projectId` = this project and role ≠ auditor               | "you" / "this team"                        | task state + `failureReason` / `reason`, age |
  | Request from another team                                                                         | `capabilityRequests.asProvider[]` | role ≠ auditor; open states                                                               | "this team"                                | request state in words + dependants count    |
  | Blockers owned by another team (e.g. waiting on Payments Co) are _not_ actionable here and appear |
  | only in Active tasks with their reason. API still enforces separation of duties. Hidden entirely  |
  | when empty — no "nothing to do" card.                                                             |

### 3. Active tasks — main focus

States `proposed, ready, running, blocked, in_review, failed`. **Order: failed, blocked, then
in review, running, ready, proposed**; newest activity first within each state. Each row: title
link, state tag, one line of who/when or the reason. "Show N finished tasks" for
`accepted`/`cancelled`.
Failed and blocked rows are marked four ways (colour is never the only cue):

1. sorted to the top;
2. a text summary under the heading: "**1 failed · 1 blocked** · 1 in review · 1 running · 1 ready";
3. a 3 px `--alert` left rule on the row and a filled tag (`--alert-wash`, bold "Failed"/"Blocked");
4. the reason line in `--ink` (not muted) starting with a bold lead: "**Run failed** 35 minutes
   ago · 3 of 41 tests failed", "**Blocked by Payments Co:** “Bulk ledger export” (in progress)".
   Empty project: replaced by the open composer "Create the first task" with one sentence on what a
   task is.

### 4. Secondary information — grouped progressive disclosure

One container, native `<details>` rows, closed by default, summary carries a one-line count:
**Plan** (objective, requirements, New requirement) · **Design** (design system, briefs, New brief)
· **Agent activity** · **Requests to other teams** · **Timeline**.
Empty project: only Plan and Design rows (things you can start now) plus one muted line "Agent
activity, requests to other teams and the timeline appear here once work starts."
Removed: "At a glance" (duplicate) and the separate Blocked / Pending reviews / Requests-from-
other-teams cards (now in Needs your attention / Active tasks).

### 5. Navigation (all tenant pages)

- Rail rows are plain list items (no `h2`), ≥ 44 px; `aria-current="page"` on Approvals,
  Operations or the company page; `aria-current="location"` on the parent company of a project,
  task, run, etc., with the child name shown muted on the row ("Acme · Billing API").
- **< 1024 px**: rail collapses to one 44 px `<details>` row: current place ("Acme › Billing API",
  prefixed for screen readers with "Current page:") and a visible "Menu ▾/▴" label. Keyboard:
  Tab reaches it 4th (skip link, brand, Sign out, Menu); Enter opens/closes; Tab moves through
  items; the current company shows the teal marker and announces `aria-current`.
- ≥ 1024 px: rail always visible, no toggle.
- < 760 px: top bar stays one row (brand, truncated org, Sign out); user name hidden.
- Rail approvals count: deferred (decision 1).

### 6. Language

- Task form: "Give the task a title." (not "Too small: expected string to have >=1 characters");
  summary notice "Check the highlighted field and try again." Same mapping for org/company/project
  forms; duplicated slug hint + error removed.
- Timeline/audit actors: member display name, not "Human 98e3d423"; events as sentences.
- Operations audit trail and attestation wording (audit F5) use the same mapping; verified there.

## States

| State                         | Design                                                                | Evidence                                                                            |
| ----------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Populated, actionable items   | header (New task) → attention (3) → active tasks → 5 detail rows      | `a-populated-1440`, `g-populated-1024`, `b-populated-768`                           |
| Populated at 375              | attention shows 2 + "Show 1 more"; Active tasks heading at 758 px     | `c-populated-375`, `c-populated-375-more-open`                                      |
| Populated, nothing actionable | attention hidden; active tasks first                                  | (same layout minus attention)                                                       |
| Empty project (can create)    | no header New task; composer open; Plan + Design rows; one muted line | `a-empty-1440`, `g-empty-1024`, `b-empty-768`, `c-empty-375-full`, `f-dark-empty-*` |
| Read-only (auditor)           | no New task / composer / attention; note                              | `d-readonly-auditor-1440`, `-375`                                                   |
| Validation error              | composer open, notice + field error, focus to first invalid           | `e-validation-error-375`                                                            |
| Success                       | redirect to the new task (existing behaviour)                         | unchanged                                                                           |
| Loading / network error       | existing `loading` / error boundary                                   | unchanged                                                                           |
| Long content                  | titles wrap; tags never shrink; 100-task page + "show finished"       | —                                                                                   |
| Dark                          | existing dark tokens                                                  | `f-dark-*`                                                                          |
| Destructive                   | N/A — none on this screen                                             | —                                                                                   |

## Tokens and components

Only existing tokens (`--teal`, `--teal-ink`, `--alert`, `--slate`, `--line`, `--paper`, `--fog`,
`--radius-control`). New CSS ≈ 200 lines (`mockup.css`): rail rows + < 1024 px disclosure,
`.crumbs`, `.version-badge`, `.btn`/`.btn.secondary`, `.composer`, `.attention` (4 px `--alert`
left rule), `.att-row`/`.att-more`, `.task-list` + `.needs-action`, filled `.state-failed`/
`.state-blocked` tags, `.task-summary`, `.more-group`, `.later`. `--alert` is used only for
things that need action (attention rule, failed/blocked rows, tags, summary).
Removed: `.stamp` (rotated badge). No new colours, gradients, shadows, icons, fonts or
dependencies. Cards on the page: attention, active tasks, details group (composer when open).

## Accessibility

- Landmarks: Breadcrumb `nav`, Workspace / Companies `nav`s, named regions "Needs your attention"
  and "Active tasks"; detail rows are native `<details>` with the `h2` inside `<summary>`.
- Focus order (desktop): skip link → main → breadcrumb → objective link → New task (3 stops after
  skipping; 11 from the very top through the rail). Enter on New task reveals the composer.
- Targets ≥ 44 px: rail rows, Menu row, header button, attention rows (whole row), "Show N more",
  detail summaries.
- Attention rows are single links: accessible name reads kind, title, owner, status and action.
- Text, not colour: kind labels, "Owner:"/"Status:" text, tag words, counts in summaries.

## Preliminary checks on the mockup (Chromium 1.64, axe-core 4.14, 2026-11-21)

- **axe** (wcag2a/aa, 21a/aa, 22aa): 0 violations in 20 runs — light/dark × populated, auditor,
  validation error × 1440 / 375, and empty × 1440 / 1024 / 768 / 375 (375 with menu open).
- **Contrast** (computed), light / dark: New task 6.35 / 7.88 · version badge 5.34 / 8.30 · muted
  facts 6.11 / 7.55 · attention action link 6.35 / 7.54 · Failed/Blocked tag 6.40 / 6.95 · bold
  red reason lead & "1 failed · 1 blocked" 7.34 / 7.37 · reason text (ink) 16.22 / 13.67 ·
  breadcrumb & rail label 5.34 / 8.30 · attention rule (non-text) 7.34 / 7.37. All ≥ 4.5:1.
- **Positions** (px from top):
  | View                              | New task bottom | Attention bottom | Active tasks heading top             | Title field bottom    |
  | --------------------------------- | --------------- | ---------------- | ------------------------------------ | --------------------- |
  | 1440 populated                    | 205             | 541              | 582                                  | —                     |
  | 1024 populated                    | 196             | 554              | 595                                  | —                     |
  | 768 populated                     | 231             | 563              | 604                                  | —                     |
  | 375 populated (viewport 812)      | 352             | 717              | **758** (before: below first screen) | —                     |
  | 375 populated, "Show 1 more" open | 352             | 813              | 854                                  | —                     |
  | 200 % zoom populated (720×450)    | 311             | 580              | 621                                  | —                     |
  | empty 1440 / 1024 / 768 / 375     | hidden          | —                | —                                    | 437 / 427 / 460 / 501 |
- **Header button**: hidden in all 8 empty views (light + dark); visible in all populated views
  for owners; absent for auditors.
- **Reflow**: no horizontal scroll at any width, including 200 % zoom.
- **Keyboard**: menu reached in 4 Tabs at 375 and 768, opens/closes with Enter, current company
  announced `[aria-current=location]`; desktop New task opens the composer with Enter.
- Not checked yet: real screen reader, forced colours, real browser zoom (approximated by
  viewport), runtime data edge cases — Step 4 on the real build.

## Implementation notes (for after visual approval)

- Files: `p/[projectId]/page.tsx` (restructure; same data calls), `components/rail.tsx` + tenant
  `layout.tsx` (list rows, < 1024 px disclosure, `aria-current`), `components/chrome.tsx`
  (`VersionStamp` → badge), `globals.css` (additions above; `.workbench` breakpoint 760 → 1024),
  form error mapping in the web form layer. No API, contract, database or authz change expected.
- Breakpoint change and badge affect every tenant page and every record page using
  `VersionStamp`; all are re-screenshotted in Step 4.
- `aria-current="location"` on project/task pages: the layout cannot see the project's company;
  pass it via a small client context or a `data-company` attribute rendered by the page.
- Attention filtering and task ordering are presentation over existing dashboard/task data; no
  business-logic change. "Show N more" on phones reuses the rail's media-dependent `<details>`
  pattern (small client component).

## Acceptance criteria (verification checklist for Step 4)

Primary action

- [ ] Can create, project with tasks: header New task visible; Enter/click reveals the composer.
- [ ] Can create, empty project: no header New task, no empty header row; "Create the first task"
      form open; Title field in the first screen at 375 / 768 / 1024 / 1440.
- [ ] Auditor: no New task, no composer, no attention; read-only note shown; API still rejects
      task creation (negative test).
- [ ] 375×812 populated: title and New task visible without scrolling.

Needs your attention

- [ ] Only items the signed-in user can act on; each shows owner, accurate status, next action.
- [ ] Hidden entirely when nothing is actionable.
- [ ] ≥ 761 px: all items with action buttons. ≤ 760 px: 2 items + "Show N more"; heading count
      equals the full total; Active tasks heading begins within the 812 px first screen.
- [ ] Whole row is one link; keyboard focus visible on the row and on "Show N more".

Active tasks

- [ ] Failed then blocked first; text summary ("N failed · N blocked · …") matches the rows.
- [ ] Failed/blocked rows: left rule, filled bold tag, ink reason line with bold lead.
- [ ] No duplicated metric; empty project shows ≤ 2 detail rows + one line.

Navigation and shell

- [ ] Rail collapses below 1024 px on all tenant pages; Menu row keyboard operable; current place
      shown and announced.
- [ ] Version badge horizontal and subordinate to title and New task on every record page.

Language, quality gates

- [ ] Plain-language validation; no raw schema text; names instead of actor ids.
- [ ] 375 / 768 / 1024 / 1440, light + dark, 200 % zoom, keyboard pass, axe 0, contrast ≥ 4.5.
- [ ] Before/after screenshots; independent `ux-auditor` review; existing tests green.

## Implementation

Implemented 2026-11-21; creator exclusion for reviews added the same day (`createdBy` on
dashboard reviews). Verification, screenshots and open gaps/deviations:
`docs/design/project-workspace-implemented/README.md`.

## Design approval

Status: APPROVED
Direction approved by: founder, 2026-11-21 — Direction A "Attention first" with 8 refinements;
decisions 2026-11-21: defer rail count, collapse < 1024 px, horizontal version badge
Visual mockups: `docs/design/project-workspace-mockups/contact-sheet.png` (+ individual PNGs);
populated refinements before/after: `docs/design/project-workspace-mockups/before-after.png`
Visual design approved by: founder, 2026-11-21
Approval notes: Direction A visuals approved as shown in contact-sheet.png and before-after.png.
Change at approval: failed-run status reads "3 of 41 tests failed" (count unambiguous on mobile).
