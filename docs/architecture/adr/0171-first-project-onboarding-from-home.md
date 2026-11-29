# ADR-0171: Carry onboarding from the first company to the first project

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, projects), contracts, domain, web (Home)
- **Amends:** ADR-0138 (Home "Continue first deliverable"), ADR-0144 (Home setup links)
- **Requirements:** WORK-002, RUN-013, PRD activation metric (§ "Founder activation")
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

Home can create the first company. Its "First deliverable" card is built from projects only: a
company without a project left the card empty, and it disappeared. The founder had to find the
company page and its project form on their own. Nothing then led them to the new project's
checklist, which is where the first deliverable is set up.

## Decision

1. **Derived from projects, under tenant scope.** `GET /v1/tenants/:tenantId/first-deliverable`
   returns `firstProject`. It lists the companies that are not archived and have never had a
   project, by name, at most 25 (`more` when there are others). The list comes from
   `NOT EXISTS (projects of the company)` under RLS. A project of any status counts, including an
   archived one or one whose work was accepted. Nothing is stored, and reading creates nothing.
2. **Choosing by name.** `?company=` asks for a company (another tenant's company is 404 under
   RLS, like `?project=`). `chosen` is that company when it qualifies, otherwise the first by name.
   Home offers **Create the first project** in the chosen company. If several companies qualify, it
   shows a GET chooser that lists them by name. The offer appears when no project is in setup, or
   when the founder asked for that company.
3. **The existing form, with the company fixed.** The offer opens `CreateProjectForm` with the
   company bound. Creating a project needs the project-create permission (owner, admin, member)
   and uses the same `Idempotency-Key` replay. An auditor sees the offer as read-only text. On
   success, the founder continues to the new project's checklist (`/p/:id?tab=tasks#setup-h`).
4. **The first project only (`onlyIfFirst`).** `ProjectCreate.onlyIfFirst` creates the project
   only when the company still has none. Otherwise the API returns `first_project_exists` (409)
   and creates nothing. All project creation in a company takes a transaction advisory lock
   (`project-create:<companyId>`). That serializes it, so a check made after the lock sees a
   teammate's project committed first. The company page's own form is unchanged.
5. **A teammate wins the race.** On `first_project_exists`, the web action redirects to
   `Home?firstProject=<companyId>`. For a company asked for that has a project now, the resume
   returns `created`, which names the company's newest project. Home says so and links to that
   project's checklist instead of offering another project.

## Consequences

- The company page still opens after company creation. Its empty state already offers the first
  project. Home's offer covers the return to Home and a refresh. Keeping that redirect leaves the
  existing journeys unchanged.
- Project creation in one company is serialized. Concurrent creates in that company wait for each
  other briefly. Creates in different companies do not.
- Objectives are not offered in Home's first-project form, because a new company has none. The
  company page's form still offers them.
- Evidence: `tests/integration/first-project-onboarding.api.test.ts`. It covers a new tenant from
  company creation through refresh, project creation and the checklist; two empty companies; an
  archived-only company; a company with accepted work; a teammate winning the race (sequential and
  concurrent); a repeated submit; an auditor; and another tenant's company.
