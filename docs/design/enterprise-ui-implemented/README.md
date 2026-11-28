# Enterprise UI (Ledger) — first slice, implementation verification (2026-11-23)

Spec: `../enterprise-ui.md` (Status: APPROVED). Approved mockups: `../enterprise-ui-mockups/ledger/`.
Decision record: `docs/architecture/adr/0049-shadcn-ui-tailwind-web-foundation.md`.
Branch `ux/enterprise-ui-ledger`; nothing committed at the time of writing.

Screenshots are not kept in the repository. The file names below are what the scripts in this
folder write here (git-ignored) when run against a local stack: `seed.mjs` for the records, then
`shoot.mjs` and `flows.mjs`. The results recorded here are from the run of 2026-11-23.

## What this slice contains

- Foundation: Tailwind CSS v4 and shadcn/ui (Base UI) with the Ledger theme; the old stylesheet
  kept in `@layer legacy` with Ledger colours and Inter, so every screen changed colour and type.
- Shell: sidebar with icons and an approvals count badge, one bordered content surface, a
  breadcrumb strip on pages that have a breadcrumb.
- Rebuilt screens: company home, AI employees, task.
- App-wide behaviour: confirmation dialogs on irreversible actions (four server-asked, twelve
  always-ask), success toasts for forms that go away, plain-language text for general API
  errors, error and not-found pages that keep the sidebar.

Not in this slice (plan phases 4–7): the other screens' forms and tabs, full breadcrumbs on
eleven detail pages, the command palette, row-peek drawers, a collapsible sidebar.

## Method

Real app, production build (`next build && next start`), API from `dist`, local Postgres,
Keycloak and Temporal. No worker and no Ollama were running, so no agent run was executed.
Records are real and made through the public API by `seed.mjs`: one organization, company
Northwind, project Invoicing, three tasks, AI employees Rae and Ghost, Carol as Auditor.
Chromium through Playwright; axe-core via `@axe-core/playwright` 4.14.0 (WCAG 2.0–2.2 A/AA).
Scripts in this folder: `seed.mjs`, `shoot.mjs` (screenshots + scroll + axe), `flows.mjs`
(interaction checks).

## Results

| Check                      | Result                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Screenshots                | 14 views × 6 sizes (1440 light/dark, 768, 375 light/dark, 720×450) = 84, plus 3 auditor views: no horizontal page scroll and axe 0 violations in all 87. Files: `<view>-<size>.png`, `auditor-*.png`.              |
| Validation (failure path)  | New project with URL name "Bad Slug": alert in the dialog, `aria-invalid` on the field, focus moved to it, dialog stays open. `flow-validation-error.png`.                                                         |
| Create (happy path)        | New department: toast "Added department Operations.", dialog closes, the department is listed. `flow-toast-success.png`.                                                                                           |
| Keyboard                   | Escape closes a dialog and focus returns to the button that opened it.                                                                                                                                             |
| Destructive confirmation   | Edit Ghost → Retire Ghost… → alert dialog; Cancel leaves Ghost active after reload. `flow-retire-confirm.png`.                                                                                                     |
| Stale version              | Two sessions edit the company; the second sees "Someone else changed this company…" and their version inside the dialog, nothing overwritten. `flow-stale-version.png`.                                            |
| Task decision              | Mark ready from the card above the tabs: toast "The task is ready for work.", Start a run appears. The Cancel task dialog has "Keep task". `flow-task-ready.png`, `flow-task-cancel-dialog.png`.                   |
| Tabs                       | History has its own URL (`?tab=history`); at 375 px the current tab is scrolled into view (right edge at 359 px for `?tab=endpoints`).                                                                             |
| Titles                     | Company and task pages are titled with the record ("Summarise the refund policy for support · AI Company OS").                                                                                                     |
| Read-only (Carol, Auditor) | No Edit/New buttons on AI employees; read-only note on the company. `auditor-*.png`.                                                                                                                               |
| Touch targets at 375 px    | No button, tab, dialog control or sidebar link under 44 px on the task page, the Cancel task dialog, the Edit employee drawer or the Retire confirmation (measured).                                               |
| Form-control borders       | `#71717a` on white (computed), about 4.8:1.                                                                                                                                                                        |
| Not found                  | A missing task inside the organization keeps the sidebar. `not-found-*.png`.                                                                                                                                       |
| Tests                      | Unit 930 passed. E2E 11 passed, 2 skipped (they skip themselves without Ollama / `GITHUB_TOKEN`; not configured here). Lint and typecheck clean. DB/integration suite not run (no API, contract or schema change). |

`flows.mjs` printed 15 PASS, 0 FAIL on the final build.

## Independent audit (ux-auditor)

First pass: **FAIL** — four P1 findings, all since fixed and re-checked by the scripts above
(not re-audited independently):

- F1 Cancel task dialog had no way to back out except the X → "Keep task" button.
- F2 Task state changes gave no feedback and dropped focus → the action now returns a message,
  shown as a toast; focus goes to the main region when its control is gone.
- F3 A rejected New project form left focus on the page → focus moves to the first invalid field
  (all four hand-written forms).
- F4 Form-control borders were 1.27:1 → `--input` is now `#71717a` (light) / `#8b8b94` (dark).
  This is darker than the approved mockups; it is an accessibility correction, not a restyle.

Also fixed from that audit: 44 px targets below 1024 px (dialog triggers, confirm buttons,
inputs, sidebar links); current tab scrolled into view; record-specific titles on company and
task; table headers 12 px muted; this README; the screenshot script (it had dropped `?tab=` so
three "tab" screenshots were copies of the default tab).

What the auditor confirmed in the app: focus trap, Escape and focus return in dialogs and the
drawer; drawer full width at 375 px; tabs as links with `aria-current`; no write controls for the
auditor role; text contrast (muted 7.7:1, success badge 6.1:1, warning badge 6.1:1 in light);
heading order; legacy pages not broken by the shell. Its screenshots (`auditor-x-*.png`) were
taken before the fixes and were removed when the evidence was retaken.

## Deviations from the approved mockups (open)

- No sidebar toggle and no "Search or jump to… ⌘K" field: neither exists yet (plan phase 6), and
  a search box that does nothing would be a placeholder.
- Below 1024 px the place is shown twice: in the Menu bar and in the page's breadcrumb.
- Edit employee drawer: actions sit at the end of the form, not in a fixed footer; "Models,
  preferred first" is a one-line field (routes separated by spaces), not one per line.
- Destructive buttons use stock shadcn styling (tinted fill), not an outline or solid red.
- The Retire confirmation reads "Retire this AI employee?" with "Cancel", not "Retire Rae?" /
  "Keep Rae".
- Overlays blur and lightly dim the page (stock) instead of a dark scrim.
- Buttons are 32–36 px tall with 8 px corners (stock) where the mockup drew 36 px and 6 px.
- AI employees: the table sits in a card titled "Employees (2)"; "Ready" and other neutral
  states have no icon.
- Task: decision buttons are the task's real transitions (Mark ready, Mark blocked, Unblock,
  Accept work, Request rework, Retry, Cancel task); each opens a dialog asking for a reason.
- No loading skeleton: one was built and removed because it overflowed at 320 px and broke the
  skip-link tab order while on screen.
- Form-control borders are darker than drawn (F4 above).

## Not verified

- The "Waiting for you" block and the sidebar count badge with a non-zero count (nothing was
  waiting in the seeded organization).
- The in-review decision (Accept work / Request rework), a populated Runs tab, pull-request
  evidence and the tracker happy path: they need a worker, Ollama or GitHub.
- The permission-denied page (`error.tsx` with the `problem:forbidden` digest): no page in the
  app returned a 403 read to the roles tried, so the digest hand-off was not exercised in a
  production build.
- Actually submitting Retire or Cancel task (only the dialogs and their Cancel paths).
- The New AI employee drawer, the execution-policy and endpoint drawers by hand (the e2e suite
  drives the policy, approval-policy and endpoint forms), and the company empty state.
- Dark-mode interaction flows (screenshots and axe only); Firefox and Safari; a screen reader;
  a touch device; real browser zoom (720×450 viewport instead); reduced motion.
- The ten screenshots under `m1-screens/`, `m2-screens/` and `m6-screens/` were regenerated by
  the e2e run and now show the new look; they were not reviewed one by one. (Since 2026-11-28 the
  e2e suites write them to `test-results/screens/` instead; the old files are at commit `0890052`.)

## Second slice — the remaining screens (2026-11-23)

Every other screen under `/t/<organization>/` was converted to the same patterns by five
implementers working on separate files, then integrated and verified centrally: organization
home, approvals (list and detail), operations, project, objective, requirement, run, knowledge,
integrations, secrets, worker pools, incidents, cross-team requests, portfolio, Find an API,
blueprints, design systems, application, interface, deployment, signal, capability request,
change proposal, design brief and design-system detail.

What changed for people using it:

- Tabs (links with `?tab=`): operations (Health · Usage · Audit trail), project (Tasks · Plan ·
  Design · Activity), integrations (Connections · Event subscriptions), incidents (Signals ·
  Ownership · Attestations · Settings), application (Interfaces · Dependencies · Repositories ·
  Releases · Data · Access), interface (Versions · Lifecycle · Proposals), design brief (Brief ·
  Concepts · Reviews · Implementation).
- Forms open from buttons in dialogs (short) or drawers (long); none is open by default.
  "Invite a person", worker-pool tokens and other one-time values stay in their dialog with a
  "Done" button until dismissed.
- Detail pages have a full breadcrumb, a record-specific title and mark their company in the
  sidebar. Members are told why the audit trail is not shown to them.
- Tables wider than their box become keyboard-focusable, named scroll regions.

### Results

| Check                          | Result                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Screenshots (production build) | 35 views × 6 sizes = 210, plus 7 auditor views: no horizontal page scroll, axe 0 violations in all 217. Covers every list/section page and every tab reachable with the seeded organization. |
| Flow checks (`flows.mjs`)      | 15 PASS, 0 FAIL.                                                                                                                                                                             |
| One-time token                 | New worker pool: after creation the form is replaced by the token field (focused) and "Done".                                                                                                |
| Confirmation                   | Revoke pool → Cancel returns focus to the Revoke button; nothing changed.                                                                                                                    |
| Server error                   | Storing a duplicate secret: the message appears in the dialog and takes focus.                                                                                                               |
| Dark mode code blocks          | `pre.code` computes to `#fafafa` on `#18181b`.                                                                                                                                               |
| Tests                          | Unit 930 passed. E2E 11 passed, 2 skipped, twice in a row on the production build. Lint and typecheck clean. DB/integration suite not run (no API, contract or schema change).               |

The e2e specs were rewritten for dialogs, drawers, tabs and toasts; no assertion was dropped.
Their keyboard helpers now wait for a dialog's focus to settle before tabbing or typing, and
their accessibility scans wait for toasts and animations to finish. The two specs that skip
without Ollama / `GITHUB_TOKEN` (`m3-runtime`, `m4-engineering`) were updated from the source
and **not executed**.

### Independent audit (ux-auditor), second slice

First pass: **FAIL** on two P1 findings, both fixed and re-checked by the scripts or by reading
the change (not re-audited independently):

- Approval links for contract changes and access requests opened a tab without the decision
  control → links now carry `?tab=proposals` / `?tab=access` (code change, not exercised in
  the browser afterwards: no pending approval of those kinds existed).
- "Reported details" on a signal was unreadable in dark mode → `pre.code` uses theme colours.

Also fixed from that audit: one-time values replace the form ("Done"); focus returns after a
cancelled confirmation and moves to a server error; New product confirms; two raw validator
messages translated; "Cross-team requests" and "Find an API" page titles; the read-only note on
Integrations; overdue-attestation and design-review links open the right tab.

The auditor confirmed in the app: axe 0 violations on 53 owner and 36 auditor page states in
light mode; all 41 dialog/drawer triggers open the right form with focus in, Cancel, Escape and
focus return; no write controls for the auditor role; validation on the field with focus on 13
forms; eight create flows with visible feedback; three confirmations whose Cancel changed
nothing.

### Open after the second slice

Closed on 2026-11-23 in a third pass (see below): Releases on narrow screens, fixed drawer
footer, requirement/proposal breadcrumbs, row-naming of per-row buttons, auditor notes on
Secrets and Approvals, the required-field sentence, sidebar collapse, command palette, row
previews.

Still open:

- Forms left inline by design or necessity: approval decision, triage, "Record step", "Approve
  the plan", "Simulate a change" (its result is the message), blueprint plan/apply.
- Fields that still take a pasted id: "Approved change proposal" (publish a version),
  "Rollback deployment id" (signal), provider evidence ids (capability request).
- Detail pages make one extra read to name their company in the breadcrumb.

### Not verified in the second slice

- Run page; deployment promote/abandon; access-grant decide/revoke; the approval decision form;
  design-brief Reviews and Implementation tabs; catalog results; creating a capability request:
  no such records or states existed in the organizations checked.
- The member role beyond what the e2e member test covers.
- Stale-version notices outside the company dialog and the secrets dialog; the permission-denied
  page; offline; a screen reader; real browser zoom; Firefox and Safari; touch devices.

## Third pass — pending items (2026-11-23)

- **Sidebar collapse:** a "Hide sidebar" / "Show sidebar" button at the top left of the content
  (1024 px and wider), remembered in the `aicos_rail` cookie so the server renders the same
  state; below 1024 px the existing Menu disclosure is unchanged.
- **Command palette:** "Search or jump to…" button (an icon below 1024 px) and ⌘K / Ctrl+K.
  It lists Home, Approvals, Operations, the decisions waiting for you, every company and its
  sections, and every company's projects, read from the API when it opens
  (`app/palette-actions.ts`). Tasks, runs and other records are not searched: that needs a
  search endpoint (API change, separate decision).
- **Row previews:** a "Preview <name>" button on project task rows, open signals (Incidents)
  and recent failed runs (Operations) opens a right-hand drawer with the record's summary and
  "Open full page" (`app/peek-actions.ts`, `components/peek.tsx`). Not added to the approvals
  list or deployments: their rows already show everything the summary would.
- **Fixed footer:** Cancel and submit are pinned to the bottom of every dialog and drawer while
  the form scrolls.
- **Releases at 375/768 px:** Revision moves under the environment below 640 px; Artifact and
  "Recorded on" show from 1024 px (both are on the Trace page).
- **Breadcrumbs:** requirement and change-proposal pages name the company and mark it in the
  sidebar.
- **Names and notes:** "Remove link to <item>", "Verify with GitHub: <connection>"; auditors see
  a read-only note on Secrets and Approvals; "Fill in “Content”." instead of "Enter a content.".

Found and fixed while verifying: the workspace bar spanned the breadcrumb strip and swallowed
clicks on breadcrumb links (caught by the e2e suite); the search button had no accessible name
below 1024 px.

### Results

| Check                     | Result                                                                                                                                                                                                                        |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Flow checks (`flows.mjs`) | 18 PASS, 0 FAIL — adds: Ctrl+K, type, Enter opens the project; task preview opens with "Open full page"; sidebar stays hidden after a reload.                                                                                 |
| Screenshots               | 7 views × 6 sizes, including the palette open, a preview drawer and the New task drawer: no horizontal scroll, axe 0 violations in all 42.                                                                                    |
| Approval link             | A real pending contract-change approval: the link opens `/i/<id>?tab=proposals` with "Change proposals" current and the decision control present.                                                                             |
| M3 agent run              | `m3-runtime` **passed for the first time in the new UI** with Ollama (`qwen3:4b`).                                                                                                                                            |
| M4 engineering            | `m4-engineering` **passed** (3.6 min) with `qwen3:30b-a3b`, Docker and the private demo repository; it opened PR #37 there as designed. It ran on the build before the workspace bar was added and was not re-run afterwards. |
| Tests                     | Unit 933 passed. E2E 12 passed, 1 skipped (M4 needs `GITHUB_TOKEN` and `AICOS_DEMO_REPO` in the environment), twice in a row on the production build. Lint and typecheck clean.                                               |

CI on GitHub does not start ("recent account payments have failed or your spending limit needs
to be increased"), so none of this was run by CI.
