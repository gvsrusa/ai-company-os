# ADR-0120: Project-scoped search for tasks and pull requests, and byte-budgeted acceptance summaries

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0052 (tenant search), ADR-0108 (requirement filters), ADR-0115 (pull request
  references, criterion-level acceptance summaries)
- **Requirements:** NFR-002 (tenant isolation), KNW-005, INT-011

## Context

1. A founder working in one project who searches `#42` gets pull requests from every repository
   of the tenant, and identically titled tasks from every project. The tenant search accepted a
   `projectId` filter only with `kind=requirement` (ADR-0108). With no kind, each kind is capped at
   5 results (ADR-0052), so the one task that matters in the current project can be ranked out.
2. ADR-0115 listed each cited evidence record's full description under every criterion it
   supported. One record supporting many criteria, long criteria and a long description pushed a
   valid summary past the knowledge body limit (`octet_length(body) <= 51200`, migration 0011).
   The receipt was intact, but the accepted work was missing from knowledge search (ADR-0115,
   "Consequences").

## Decision

### Project scope in the tenant search

- `SearchQuery.projectId` now applies to `kind=task`, `requirement` and `pull_request`
  (`PROJECT_SCOPED_KINDS` in `packages/contracts`). With no `kind`, a scoped search reads only those
  three kinds. Any other kind with `projectId` is `400 validation_failed` (path `projectId`).
  `status` still needs `kind=requirement`.
- The project is resolved inside the caller's tenant transaction under RLS. A project the caller
  cannot see (another tenant's, or none) is `404 not_found`, not an empty page. This now applies
  to `kind=requirement` too.
- The predicate is part of each kind's own WHERE (`k.project_id` for tasks and for a pull
  request's task, `r.project_id` for requirements). It runs before ranking, the per-kind cap of 5,
  `LIMIT` and `OFFSET`, so a match that falls below the tenant-wide cap is found in scope.
- The cursor of a scoped `task` or `pull_request` search is bound to
  `[tenant, project, kind, normalized query]`, where the normalized query is the PR reference when
  there is one. Replaying it in another project, unscoped, or under another kind is
  `invalid_cursor`. Requirement cursors keep their ADR-0108 binding.
- The ADR-0115 reference parser and stored-record-only lookup are unchanged. A full URL or
  `owner/repo#n` of another project's pull request returns an empty page in scope. Nothing is
  read from GitHub.
- Web: on a project page (`/t/<tenant>/p/<project>`), the command palette shows a "Search in"
  pair, **This project · <name>** and **Whole workspace**. Each is a button with `aria-pressed`,
  and the workspace scope is the default. In project scope, the palette lists only that project's
  records, not static places. Under the results, "Only <project>." comes with a **Search the whole
  workspace** link, which also shows when nothing matches.

### Byte-budgeted acceptance summary

- The body is assembled by `acceptanceSummaryBody` (`apps/api/src/knowledge/acceptance-summary.ts`).
  It is budgeted in UTF-8 bytes against 51,200.
- Each cited record gets one short reference, `E1`, `E2`, … in listing order. Its full
  description appears once, under "Cited by the reviewer:" (`- [cited] … [evidence <id>] (E1)`).
  An assessed criterion carries only `Supported by cited evidence: E1, E3`. Linked records that
  were not cited are listed apart, without references, and never beside a criterion.
- Always kept: the decision line with the receipt link, every criterion's position and
  assessment (supported, explicitly unassessed, or no assessment recorded), the evidence header
  counts, and exact omission counts.
- When the body does not fit, the descriptive text is cut first, in steps: description,
  criterion wording, reason, title and URIs. Cuts happen on code-point boundaries and are marked
  with `…`. Only after that is detail dropped: first the largest number of uncited records that
  fits (exact count stated), then cited records' URIs, digests and times, then their
  descriptions (id and reference kept). A closing line says what was shortened or left out, with
  `Full detail: <receipt link>`.
- Every linked evidence record is still written to `knowledge_evidence`, whatever is listed.
- These rules are unchanged: no evidence means no summary; the savepoint still records any
  other ingestion failure without failing the acceptance, its receipt or its assessments.
- Applies to new summaries only. Knowledge items are immutable, and nothing is backfilled.

## Consequences

- No migration. The project predicate uses the existing `(tenant_id, project_id)` task indexes.
- `projectId` with no kind was `400` before. It is now a valid scoped search.
- A body that still exceeds the limit at the most compact rendering would fail ingestion as
  before. Within the contract limits (300-character title, 2,000-character reason, at most 100
  criterion positions, 20 cited records) this is not reached.

## Tests

- `tests/integration/project-scoped-search.api.test.ts`: `#42` in two projects, scoped and
  tenant-wide; another project's full URL, `owner/repo#n` and record id return empty in scope;
  identical task titles where the scoped match falls below the unscoped cap; only scoped kinds
  are searched; cursor replay across projects, kinds and unscoped searches; a foreign or
  unknown project gets 404; a non-member and a suspended member get 404; zero GitHub requests.
- `tests/integration/acceptance-summary-criteria.api.test.ts`: references reused per criterion;
  a huge multibyte assessed summary (one citation shared by 15 criteria, 5 explicitly unassessed,
  uncited evidence) is ingested within 51,200 bytes, searchable, with all evidence linked; no
  evidence still means no summary; an injected, independent ingestion failure (trigger) leaves
  the acceptance and its assessments intact.
- `tests/integration/knowledge-ingest.api.test.ts`: the former oversized failure is ingested
  within the limit; an injected failure is still recorded and audited.
- `apps/api/src/knowledge/acceptance-summary.test.ts`: reference reuse, distinct assessment
  states, multibyte shortening, exact uncited omission counts, brief and reference-only fallbacks.
