# Project workspace — implementation verification (2026-11-21)

Spec: `../project-workspace.md` (Status: APPROVED). Contact sheet: `contact-sheet.png`
(source `contact-sheet.html`). Before: `../audit-2026-11-21/05-project-desktop.png`, `06-project-375.png`.

## Method

Real app, production build (`next build && next start`), API and worker from `dist`, local
Postgres + Keycloak. Chromium (Playwright 1.64), axe-core 4.14 (wcag2a/aa, 21a/aa, 22aa).
Records are real (no mock data):

- Populated: tenant "Reuse mwqjpu55" (created by the M6 e2e run), project Commerce, with an
  accepted capability request from Analytics plus tasks added through the public API as
  Alice: two manually blocked, one ready, two proposed.
- Empty: org "Alpha Labs" → Acme → Billing API (created through the UI during the audit).
- Read-only: Carol, joined as Auditor through the invitation API.
- Real runs: tenant "UX verification mwqoldrp" → Northwind → Invoicing, created through the
  public API. Agent runs on the local model (Ollama `qwen3:4b`): T1 created by Dave, T2 by Alice
  (no named reviewer), T3 by Alice naming Dave reviewer → all three `in_review`; T4 run by an
  agent whose allowed route is a model Ollama does not have → the run failed for real.

## Results

| Check                             | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Widths 375 / 768 / 1024 / 1440    | Populated, empty, read-only; light + dark (22 views). No horizontal scroll.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| axe                               | 0 violations in 24 runs (22 views + 2 at 200 % zoom).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Primary action, populated         | New task bottom: 273 / 215 / 180 / 189 px (375 / 768 / 1024 / 1440). Enter reveals the composer; Cancel hides it.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Primary action, empty             | No header button; "Create the first task" open; Title field bottom 542 / 501 / 468 / 477 px.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Active tasks at 375 × 812         | Heading top 679 px (first screen). Attention shows 2 + "Show 1 more", heading count (3).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Read-only (Auditor)               | No New task, composer or attention; note shown. API `POST /v1/projects/:id/tasks` as Auditor → **403 forbidden**.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Validation                        | Empty submit: alert "Fix the highlighted fields and try again.", field "Enter a title.", `aria-invalid`, focus moves to Title.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Collapsed nav (375, 768)          | 4th Tab stop; Enter opens/closes; items 44 px with visible focus; current company `aria-current="location"`, name "Acme, viewing Commerce".                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Show more (375)                   | Reached by Tab with visible focus; Enter opens; focus moves to the revealed row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Screen-reader exposure            | Chromium accessibility tree: Menu and Show more are disclosure buttons with `expanded` false/true; decorative arrows excluded from names (`content: … / ''`); attention rows are single links naming kind, title, owner, status, action.                                                                                                                                                                                                                                                                                                                                    |
| Forced colours                    | 1440 + 375: current-rail and failed/blocked markers fall back to `CanvasText` borders; tags and leads stay readable.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 200 % zoom, emulated              | 720 × 450 CSS px at device pixel ratio 2: no horizontal scroll, axe 0, New task 279 px (`zoom200-*`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 200 % zoom, real browser zoom     | 1440 × 900 window, tab zoom set to 2.0 with `chrome.tabs.setZoom` (the browser's own zoom level): CSS width 1440 → 720, DPR 1 → 2, Menu row shown, no horizontal scroll, Sign out fully visible, `h1` bottom 192 px, axe 0 on populated, empty and real-runs projects (`real-zoom200-*`).                                                                                                                                                                                                                                                                                   |
| Self-review exclusion (real runs) | Alice sees: "Failed run · Draft the overdue-invoice reminder text" (owner: you) and "Review · Summarise the refund policy" (Dave's task); not her own T2/T3. Dave sees: T3 "you (named reviewer)" and T2 "any reviewer"; not his own T1. axe 0 (`real-runs-*`).                                                                                                                                                                                                                                                                                                             |
| Failed-run row (real run)         | Attention: "Failed run · … Owner: you · Status: failed 1 minute ago · PermanentModelError: model endpoint returned 404." Active tasks: left rule, filled "Failed" tag, "**Run failed** 1 minute ago · …".                                                                                                                                                                                                                                                                                                                                                                   |
| Tests                             | Unit 930 passed (incl. `attention.test.ts`: creator excluded — unassigned, self-named, brief author — and eligible reviewer included; fails when the creator check is removed). DB 737 passed, 16 skipped (dashboard returns `createdBy` for task and brief reviews); the one failure, the real-model recovery test, collided with the running worker's port 4002 and passed when rerun alone. E2E 13 passed incl. M3 (real `qwen3:4b` run, accepted) and M4 (real `qwen3:30b-a3b` sandboxed coding run, PR on `gvsrusa/aicos-demo-orders`). Lint, typecheck, format clean. |

## Independent audit (ux-auditor)

No P0/P1. Fixed and re-verified: P2-1 blank band above short tenant pages below 1024 px
(`grid-template-rows: auto 1fr`; Approvals title 319 → 148 px at 768), P2-2 focus lost after
"Show N more" (focus now moves to the first revealed row), P3-4 no way to close the composer
(Cancel link). Verdicts after fixes: G3 PASS for the checks above; G4 no unresolved P0/P1.

## Gaps and deviations (open)

- **VoiceOver not verified (blocked).** Starting VoiceOver from the terminal opened the
  VoiceOver Quickstart instead (first-run prompt needs a person), this terminal has no Screen
  Recording permission (caption panel cannot be captured) and VoiceOver's AppleScript control
  is off (needs an admin setting). Exposure is verified from Chromium's accessibility tree only.
  Manual check (≈3 min): Safari or Chrome at a window under 1024 px, Cmd+F5, Tab to "Current
  page: … Menu" → expect "collapsed, disclosure triangle"; Ctrl+Option+Space → "expanded";
  Tab → "Acme, viewing Commerce, current location, link"; at < 761 px Tab to "Show 1 more" →
  Ctrl+Option+Space → focus lands on the revealed request row.
- Reviews where the creator named themselves reviewer (owners/admins may) are hidden from
  everyone's attention list (the API lets only that reviewer accept); the task still shows as
  "In review" in Active tasks.
- Failure reasons are shown as the runtime records them, e.g. "PermanentModelError: model
  endpoint returned 404" — technical wording; a plain-language mapping is not in scope.
- Real browser zoom was applied with the browser's tab zoom API, not by pressing Cmd/Ctrl + "+"
  (Playwright cannot press browser-UI shortcuts); the resulting zoom state is the same.
- Spec deviations (remaining):
  - provider-request rows say "Open request" and show the request state ("accepted") without
    the dependants count (not in the dashboard data);
  - active-task rows show "Updated N ago" instead of the assignee (agent names need another call);
  - a "Requests from other teams" details row is kept because it holds the provider queue
    (priority, plan, impact) that has no other home on the page;
  - the composer has a Cancel link (added after the independent audit; not in the mockups).
- Escape does not close the open Menu (native `<details>` behaviour; not in spec).
- Rail `aria-current="location"` is set by project and task pages only; runs, applications,
  designs etc. still show no parent marker.
- "Back to newest" in the Timeline reloads the page with the Timeline group closed (an anchor
  cannot open `<details>`).
