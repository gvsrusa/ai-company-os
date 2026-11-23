# Visual refresh (Direction B) — implementation verification (2026-11-23)

Spec: `../visual-refresh.md` (Status: APPROVED). Approved mockups: `../visual-refresh-mockups/b/`.

## Method

Real app, production build (`next build && next start`), API and worker from `dist`, local
Postgres + Keycloak + Temporal, Ollama for the M3 run. Chromium via Playwright MCP, axe-core
4.14.0 (WCAG 2.0–2.2 A/AA). Records are real: org "UX verification mwqoldrp" (3 task reviews
waiting for Alice, company Northwind, project Invoicing); a new org created through the UI
during the check (empty states, company Acme, project Billing API, one objective); Carol as
Auditor in an existing org.

## Results

| Check                        | Result                                                                                                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Org home, company, approvals | 375 / 768 / 1440 light, 375 / 1440 dark, 720×450 for the company page (`home-*`, `company-*`, `approvals-*`): no horizontal scroll, axe 0 in all 16.                                                                 |
| First content at 375×812     | h1 / first region top: home 61 / 201 px, company 92 / 231 px, approvals 61 / 206 px (criterion: ≤ 400).                                                                                                              |
| First run (happy path)       | Create organization → empty home shows only "Create the first company" and People → company → "Create the first project" → project page. `home-empty-1440.png`, `company-empty-*.png`.                               |
| Validation (failure path)    | URL name "Bad Slug": alert "Fix the highlighted fields and try again.", field message, `aria-invalid="true"`. `home-validation-error-1440.png`.                                                                      |
| On-demand forms              | All seven hidden by default; the link reveals exactly one and focus moves to it, so the next Tab is its first field; Cancel/Close hides it and returns focus to the link. `company-new-project-open-1440.png`.       |
| Invite                       | "Invite a person" → "Create invitation link" → single-use link shown in the form's status. `home-invite-open-1440.png`.                                                                                              |
| Sidebar                      | Company = `aria-current="location"`, section = `"page"`; "More sections" opens with Enter and is open on its own seven pages; rows 36 px at 1440, 44 px in the Menu at 375. `company-more-open-1440.png`.            |
| Menu at 375                  | Closed on load; Enter opens it; smallest target 44 px. `company-menu-open-375.png`.                                                                                                                                  |
| Read-only (Carol, Auditor)   | Home, company, approvals: no buttons, forms or form links; read-only note; no "Waiting for you"; axe 0. `*-readonly-*.png`.                                                                                          |
| Pages that inherit the shell | Project and objective pages mark their company ("Acme, viewing …"); section pages have a company breadcrumb and their own h1 (`secrets-in-new-shell-1440.png`, `project-…`, `objective-…`).                          |
| Tests                        | Unit 930 passed. E2E 12 passed, 1 skipped (M4: needs `GITHUB_TOKEN` and the demo repository, not configured on this machine). Lint, typecheck, format clean. DB/integration suite not run (no API or schema change). |

## Independent audit (ux-auditor)

No P0/P1. Verdicts: G3 PASS; G4 PASS with conditions. Screenshots: `auditor-*.png`.

Fixed and re-verified after the audit:

- P2-1 on-demand forms did not manage focus → the form section takes focus on open; Cancel/Close
  targets the opening link.
- P2-2 objective page had no location → it now marks its company in the sidebar and has the
  standard breadcrumb.
- P3-1 mobile bar named only the company on section pages → "Acme › Secrets".

Open (not introduced by this change; need a decision):

- P2-3 the AI employees table breaks words per letter at 375 px.
- P2-4 form-control borders use `--line` (about 1.6:1 on white; WCAG 1.4.11 asks 3:1). Changing
  it is a token-usage decision.
- P3: generic document titles ("Company", "Home") and two that differ from their navigation label
  ("Catalog" / Find an API, "Capability requests" / Cross-team requests); text links in content
  are 20–22 px tall; organisation box, account and Sign out sit outside a landmark; the current
  sidebar item can start below the fold in a short window; after a failed "Create company" focus
  stays on the page instead of the first invalid field (existing form).

## Deviations from the mockups

- Sidebar shows "None waiting" when nothing waits (the mockup showed no text; the acceptance
  criterion asks for text).
- The first-company form keeps its Status field (the mockup omitted it).
- Departments keep their nesting and per-department "Edit" disclosure.
- Objective rows add the objective's status after the project count.
- Approvals rows at 375 px show the waiting time on a third line.
- Pages outside the three screens keep boxed sections on the new white surface.

## Not verified

A real screen reader; a touch device (the 44 px touch rule was checked only through the narrow
layout); real browser zoom (720×450 viewport used instead); member role; Firefox and Safari; the
M4 journey, whose updated invite and design-role steps were exercised by hand instead; the
"three projects in the first viewport" case with exactly three projects.
