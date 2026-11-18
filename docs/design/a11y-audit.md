# Accessibility audit — core flows (NFR-006)

- **Date:** 2026-11-17
- **Target:** WCAG 2.2 AA for the web app (`apps/web`), signed-in workspace and public pages.
- **Method:** the app was driven in Chromium (Playwright 1.64) against the real local stack
  (Keycloak, PostgreSQL, API, worker, web production build), with data arranged through the
  public API. For every page: axe-core 4.14 (`@axe-core/playwright` 4.14.0, tags wcag2a, wcag2aa,
  wcag21a, wcag21aa, wcag22aa), then an inspection of what a screen reader exposes — page title,
  `lang`, landmarks (banner, named navigation, main, named regions), the heading outline, and
  field labels — and a reflow check at a 320 px viewport. Keyboard-only flows were performed with
  Tab, Shift+Tab, typing and Enter only, checking the focus indicator at every stop.
- **Automated in:** `tests/e2e/a11y-keyboard.spec.ts` (runs in `pnpm test:e2e`); the inventory
  each run produces is written to `test-results/a11y-inventory.json`. Earlier journeys keep
  their own axe checks (`m1-journey`, `m2-catalog`, `m3-runtime`, `m4-engineering`, `m6-reuse`,
  `knowledge`, `ops-incidents`).
- **Limits:** no assistive-technology session with a human tester (NVDA, JAWS, VoiceOver) was
  run; the screen-reader view is inferred from the accessibility tree and DOM semantics. Colour
  contrast is covered by axe for rendered states only (not hover-only states). Dark mode was not
  audited separately.

## Pages audited

Pages added or changed by the PRD-completion tasks 1–14, plus the shared shell. "Regions" are
`<section>`s named by their heading (exposed as region landmarks).

| Page                                   | Title (`· AI Company OS`) | h1                                       | Navigation landmarks                   | Named regions | axe (all impacts) | Reflow 320 px |
| -------------------------------------- | ------------------------- | ---------------------------------------- | -------------------------------------- | ------------- | ----------------- | ------------- |
| Company dashboard `/c/:id`             | Company                   | company name                             | Workspace, Companies, Company sections | 5             | 0                 | pass          |
| Project dashboard `/p/:id`             | Project                   | project name                             | Workspace, Companies                   | 14            | 0                 | pass          |
| Requirement trace `/r/:id`             | Requirement               | `REQ-1: …`                               | Workspace, Companies                   | 6             | 0                 | pass          |
| Objective `/o/:id`                     | Objective                 | objective title                          | Workspace, Companies                   | 3             | 0                 | pass          |
| Design systems `/c/:id/design-systems` | Design systems            | company name                             | Workspace, Companies, Company sections | 2             | 0                 | pass          |
| Design system `/ds/:id`                | Design system             | design system name                       | Workspace, Companies                   | 1             | 0                 | pass          |
| Change proposal `/cp/:id`              | Change proposal           | `Migration plan: 1.0.0 → 1.1.0`          | Workspace, Companies                   | 2             | 0                 | pass          |
| Deployment / release trace `/d/:id`    | Deployment                | `Deployment to production: <revision>`   | Workspace, Companies                   | 2             | 0                 | pass          |
| Approval center `/approvals`           | Approvals                 | Approvals                                | Workspace, Companies                   | 2             | 0                 | pass          |
| Approval detail `/approvals/:id`       | Approval request          | `Promote <rev> (<digest>) to production` | Workspace, Companies                   | 2             | 0                 | pass          |
| Catalog `/c/:id/catalog`               | Catalog                   | company name                             | Workspace, Companies, Company sections | 0             | 0                 | pass          |
| Capability requests `/c/:id/requests`  | Capability requests       | company name                             | Workspace, Companies, Company sections | 2             | 0                 | pass          |
| Incidents `/c/:id/incidents`           | Incidents and operations  | `Acme: incidents and operations`         | Workspace, Companies, Company sections | 5             | 0                 | pass          |
| Operations `/operations`               | Operations                | Operations                               | Workspace, Companies                   | 6             | 0                 | pass          |
| Application `/a/:id`                   | Application               | application name                         | Workspace, Companies                   | 9             | 0                 | pass          |
| Interface `/i/:id`                     | Interface                 | interface name                           | Workspace, Companies                   | 5             | 0                 | pass          |
| Signed out `/signed-out`               | Signed out                | You are signed out                       | none (no navigation on the page)       | 0             | 0                 | n/a           |

Every page: `lang="en"`, one banner (top bar), one `main`, exactly one h1, no skipped heading
level, every navigation landmark named, every form field programmatically labelled.

### Administration pages (completion phase 2, task 6)

`tests/e2e/admin-ui.spec.ts` runs axe (WCAG 2.2 AA tags, 0 serious or critical), the title
check and a 320 px reflow check on: Worker pools `/c/:id/worker-pools` (empty and with the
one-time token shown), Secrets `/c/:id/secrets` (including the stale-version conflict state),
Blueprints `/c/:id/blueprints` (empty, versions, dry-run plan), AI employees and policies
(agent edit open, after policy and endpoint edits), Knowledge (list and edit), Integrations
(delivery log open), Incidents (triage queue and sources), Task (issue tracker), Application
(asset graph tree) and Requirement (link forms). Destructive actions confirm through a second
explicit submission announced in a live region; the pool token appears once in a labelled
read-only field.

## Checklist and results

| #   | Check (WCAG)                                                    | Result | Notes                                                                                                                                                                                                             |
| --- | --------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | No axe violations, any impact (multiple)                        | Pass   | 0 violations of any impact on the 17 pages above.                                                                                                                                                                 |
| 2   | Page titled (2.4.2)                                             | Fixed  | **F1**: every page was titled "AI Company OS". Each page now exports a title naming the page type; the root template appends the product name. Asserted by the e2e.                                               |
| 3   | Language of page (3.1.1)                                        | Pass   | `<html lang="en">`.                                                                                                                                                                                               |
| 4   | Landmarks and structure (1.3.1)                                 | Pass   | banner, named `nav`s (Workspace, Companies, Company sections), one `main`, sections named by their h2.                                                                                                            |
| 5   | Headings and labels (2.4.6), heading outline                    | Pass   | One h1 per page; no level skipped (h1 → h2 → h3).                                                                                                                                                                 |
| 6   | Labels or instructions (3.3.2), name/role/value (4.1.2)         | Pass   | 0 unlabelled inputs, selects or textareas; field errors use `aria-invalid` and `aria-describedby` (existing M1 journey asserts).                                                                                  |
| 7   | Bypass blocks (2.4.1)                                           | Pass   | "Skip to content" is the first Tab stop on a fresh load, visible when focused (on screen, x ≥ 0), Enter moves to `#main`, the next Tab lands inside `main`. Checked on project, task, approvals, approval detail. |
| 8   | Focus visible (2.4.7), focus appearance                         | Pass   | Every Tab stop on the three flows below showed a ≥ 2 px outline (`:focus-visible`, 3 px teal) or ring; asserted at each stop.                                                                                     |
| 9   | Keyboard (2.1.1), no keyboard trap (2.1.2), focus order (2.4.3) | Pass   | Three main flows completed with the keyboard only (below); Tab order follows the visual order (rail, then main top to bottom).                                                                                    |
| 10  | Reflow (1.4.10)                                                 | Fixed  | **F2**: at 320 px, 7 of 16 pages scrolled sideways (59–684 px). Fixed in CSS; all 16 now 0 px. Asserted by the e2e.                                                                                               |
| 11  | Status messages (4.1.3)                                         | Pass   | Form results are in `role="status"` (`aria-live="polite"`); errors in `role="alert"`.                                                                                                                             |
| 12  | Untrusted content shown as text (security + 1.3.1)              | Pass   | Covered by `ops-incidents.spec.ts` (markup in a signal title is shown literally).                                                                                                                                 |

### Keyboard-only flows (Tab stops counted from a fresh page load)

| Flow                                          | Steps                                                                                                                            | Tab stops to the control                        | Result                                                             |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------ |
| Add a requirement (project page)              | Tab to "New requirement" disclosure → Enter → Tab to statement, type → Tab to rationale, type → Tab to "Add requirement" → Enter | 9 to the disclosure; 1 from rationale to submit | Pass: the requirement appears in the table                         |
| Create a task (project page)                  | Tab to Title, type → Tab to Acceptance criteria, type → Tab past the three selects → "Create task" → Enter                       | 13 to Title; 4 to submit                        | Pass: the task page opens with the new title as h1                 |
| Decide an approval (approval center → detail) | Tab to the request link → Enter → Tab to Decision (Approve preselected) → Tab to Reason, type → Tab to "Record decision" → Enter | 8 to the link; 9 to Decision; 1 to submit       | Pass: recorded, "Approved so far: 1", status Approved after reload |

## Findings

| ID  | Finding                                                                                                                                                                                                                           | Severity | Status                                                                                                                                                                         |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | All 29 pages shared the title "AI Company OS", so browser tabs, history and the screen-reader announcement on navigation could not tell pages apart (2.4.2, Level A).                                                             | Serious  | **Fixed**: `export const metadata = { title }` on every page (e.g. "Approval request · AI Company OS").                                                                        |
| F2  | At 320 px the main column grew past the viewport: the grid track was `1fr` (min-content), so long digests, revisions and record headers forced sideways scrolling; `.kv` definition lists used `max-content` labels (1.4.10, AA). | Serious  | **Fixed**: `.workbench` tracks `minmax(0, 1fr)`, `.main { min-width: 0; overflow-wrap: anywhere }`, `.kv` labels `fit-content(50%)`. Wide data tables keep their own scroller. |
| K1  | Titles name the page type, not the record ("Project", not "Commerce · Project").                                                                                                                                                  | Minor    | Open: the h1 names the record; per-record titles need `generateMetadata` per page (a second data read per page). 2.4.2 is met (titles describe the purpose).                   |
| K2  | After a client-side navigation (e.g. a form redirect to the new task) the next Tab goes to the first link inside `main` rather than to the skip link; Next.js moves the sequential-focus starting point to the changed segment.   | Info     | Not a defect: the skip link stays reachable with Shift+Tab and the content is reached sooner. Fresh loads start at the skip link (checked).                                    |
| K3  | No session with a real screen reader or a disabled user was run.                                                                                                                                                                  | Process  | Open: schedule an NVDA + VoiceOver pass on the three flows before general availability.                                                                                        |
