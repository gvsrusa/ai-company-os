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
  the e2e run and now show the new look; they were not reviewed one by one.
