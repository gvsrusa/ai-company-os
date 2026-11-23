# UX audit — AI Company OS web, 2026-11-21

Method: production build (`next build && next start`) on the local stack, Chromium via Playwright
MCP, signed in as `alice@alpha.test`. First-run journey performed through the UI: create org
"Alpha Labs" (incl. empty-submit validation) → company "Acme" → project "Billing API". Returning-user
journey reviewed on approvals, operations and project pages. Independent second pass by the
`ux-auditor` subagent (screenshots `auditor-*.png`). No code changed.

Viewports: 1440×900, 768×1024, 375×812. Platform: web (Chromium) only.

Dev-environment note (not a product finding): under `next dev`, the page reloaded continuously
(939 HMR reconnects in < 1 min) while Playwright MCP wrote logs to `.playwright-mcp/` in the repo
root. Production build is unaffected. Consider adding `.playwright-mcp/` to `.gitignore`.

## Top five problems (highest impact first)

| #   | Sev | Problem                                                                                                                                                                                                                                                                                    | Evidence                                                                                                                                                                                                                                                                | Fix                                                                                                                                                                      |
| --- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F1  | P1  | **Project page: primary action buried under 14 equal cards.** First task, the last first-run step, is the hardest to find.                                                                                                                                                                 | `05-project-desktop.png`, `06-project-375.png`, `auditor-project-1440-full.png`. 14 `h2` sections, 13 empty on a new project; `Create task` at y=3509 of 3608 px at 375 (≈4.3 screens); 21 Tab stops before its first field; blocked/review/request counts shown twice. | Redesign — see `../project-workspace.md`.                                                                                                                                |
| F2  | P1  | **No "what needs me" signal on the way in.** Returning user must open approvals, operations and every project to find blocked or waiting work.                                                                                                                                             | `auditor-org-1440.png`, `09-approvals-1440.png`: rail links carry no counts; org home is companies table + admin forms.                                                                                                                                                 | Text counts in the rail ("Approvals · 2 waiting for you"); "Needs attention" region on org home linking to records.                                                      |
| F3  | P1  | **Mobile: content starts 544 px down.** Rail + 12 company tabs (5 wrapped rows) precede the record; contradicts selected concept ("narrow < 760px: rail becomes a disclosure", `m1-concepts.md:42`).                                                                                       | `07-company-375.png`, `auditor-company-375.png`: h1 top at 544 px of 812.                                                                                                                                                                                               | Rail as `<details>` below 760 px; tabs as one scrolling row with `aria-current`.                                                                                         |
| F4  | P2  | **Wayfinding & navigation consistency.** No `aria-current` on any rail link; "Acme" loses highlight on project/sub-pages; 12 flat company tabs; title sits below tabs on company home but above tabs on sub-pages; rail links 21 px tall (< 24 px WCAG 2.5.8) and each wrapped in an `h2`. | `04-company-desktop.png` vs `08-agents-1440.png`; DOM: `nav a[aria-current]` = 0 on all pages audited.                                                                                                                                                                  | `aria-current` + visual marker on active rail item; group tabs (Build · Operate · Settings); one header order; 44 px rail rows; list items, not h2.                      |
| F5  | P2  | **System language leaks into UI.** Raw Zod errors ("Too small: expected string to have >=1 characters") plus duplicated slug hint; audit trail shows "Human 98e3d423" and `project.created`; fresh org shows 4 "Overdue policy attestations (never attested)".                             | `02-org-empty-submit.png`, `10-operations-1440.png`.                                                                                                                                                                                                                    | Map validation issues to plain messages in `packages/contracts`/form layer; show member display names and sentences; label "Not yet attested" until a due window passes. |

Other findings (auditor): org home keeps "Create company" as the dominant action after a company
exists (P2); "Tasks: none" vs "0" inconsistency (P3); decorative rotated version stamp (P3);
URL name not derived from the name field (P3).

## Weakest screen

Project workspace — chosen independently by both passes. Spec with three directions:
`docs/design/project-workspace.md` (Status: DRAFT, awaiting human selection).

## Gate status (QUALITY_GATES.md)

- G3 Rendered and interacted: **NOT VERIFIED** — no overflow/clipping at 375/768/1440; first-run
  create flow and one validation recovery observed. Not exercised: stale-version conflict,
  loading/network error, permission-denied role, dark scheme, 200% zoom, full keyboard pass,
  measured contrast.
- G4 Independent audit: **FAIL** — F1–F3 are unresolved P1s.
