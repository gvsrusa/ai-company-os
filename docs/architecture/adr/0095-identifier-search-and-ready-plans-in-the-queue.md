# ADR-0095: Identifier search, and ready plans in the work queue

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Amends:** ADR-0052 (tenant record search), ADR-0051 (work queue), ADR-0059 (plan drafts)
- **Requirements:** NFR-002 (tenant isolation), LIF-009, ORG-003

## Context

1. **The identifiers people copy found less than titles did.** Tenant search (ADR-0052) knew
   eight kinds of record. A run id was not one of them. A deployment's title held only seven
   characters of its revision, so a full commit SHA pasted from CI found nothing. A build had no
   search result at all. ADR-0087 made build and artifact identity matter when one commit is
   rebuilt, and nothing could find "the builds of this digest".
2. **Approval titles were matched over the newest 200 requests only.** An older request could be
   found only by its id. A stored target that predates its action's current shape could break
   the code-derived title, which the approval center and search both call.
3. **A delegated plan had no way back to the founder.** Whoever asked an AI employee to draft a
   plan had to come back to the objective and reload. The objective page chose the requested
   draft from a list capped at 50 and fell back to the newest draft when the id was not in it,
   so an old link could open a different proposal.

## Decision

### 1. Exact identifiers (search)

- `q` is an **identifier** when it is a UUID, a full 40-hex commit SHA, or
  `sha256:<64 hex>` (case-insensitive; `identifierOf`). Anything else is title text, as before.
- Two kinds are added: `run` (title `Run of <task title>`, context company and project; opens
  `/run/:id`) and `build` (title `<app> · <revision[0:12]> · <name or source>[, attempt n] ·
build <id[0:8]>`; context company, application and owning project). Both are found **only by
  an identifier**, never by title text. Each kind needs its page's read action: `run.read` and
  `catalog.read`.
- Identifier matching, per kind, inside the same tenant-filtered SELECT as before (composite
  keys, explicit `tenant_id`, RLS on top):
  - id: every kind;
  - full SHA: deployments and builds with that revision;
  - digest: deployments of that digest, and every build that recorded an artifact with it.
    Every build of a shared SHA or digest is listed separately, newest first, with its repository
    (`SearchContext.repositoryId/repositoryName`, new and nullable). Builds and deployments of
    another tenant never appear, whatever they share.
- `SearchResult.identifier` (`id` | `revision` | `digest` | null) says what matched. Identifier
  results rank before every title result (`byRelevance`), then by tier and recency. An identifier
  is never also matched as title text. With a `kind`, identifier results page like any other
  (offset cursor up to 100).
- A deployment's title now shows 12 revision characters, like the rest of the app; a 7-character
  prefix still matches as `contains`.
- `GET /v1/builds/:buildId` (`catalog.read`) returns one `Build` with its artifacts. A build
  result opens `/a/:applicationId?build=:id#build-:id`: the Releases tab reads that build by id,
  lists it (first, when older than the newest 100) and marks its row (`data-state="selected"`,
  `aria-current`). A build of another application, or one the caller cannot read, is said so,
  and no other build is selected in its place.
- Migration 0082 adds `builds (tenant_id, revision)` and `deployments (tenant_id,
artifact_digest)` indexes for the tenant-wide exact lookups.

### 2. Approval titles over every request

- `approvalTitle(action, target)` is the one title, used by the approval center and by search.
  A target its action's title cannot render (it throws, or yields `undefined` text) gets the
  action's plain description with "(earlier request format)"; an unknown action shows its name.
- Search reads **all** of the tenant's approval requests, in keyset pages of 500 (`created_at`,
  `id`), fetching only the columns the title needs, and matches each title in the API. The
  per-statement timeout (2 s) still applies. Ranking and the per-kind cap are unchanged.

### 3. Ready plans in the work queue

- New kind `plan_ready`: a plan draft with status `ready` (generated, not applied; failed and
  cancelled drafts never appear). It goes to its **creator** while they are an active member
  whose role holds `task.write`; otherwise to **owners and admins**, with a note saying why.
  Record `{type: plan_draft}`, title `Task plan for <objective title>`; the detail counts the
  included tasks, or says why the plan can no longer be applied (the objective changed since
  the draft: the existing "draft a new plan from the current objective" explanation; or its
  project was unlinked).
- The link is `{resource: objective, anchor: plan, draftId}` → `/o/:objectiveId?draft=:id#plan-h`
  (`queueLinkPath`). It is never pushed: no push kind carries it.
- The objective page reads a requested draft **by id** (any age) and shows it only when its
  `objectiveId` is the URL's. A malformed id, another objective's draft, or one the caller cannot
  read shows a message and no draft in its place; an older draft outside the newest 50 is shown
  with a note.
- **Dismissal:** `POST /v1/plan-drafts/:draftId/queue-dismissal` (`task.write`, If-Match: draft
  version, empty strict body) records `plan_draft_queue_dismissals (tenant, company, draft,
draft_version, user)` (migration 0082: ENABLE+FORCE RLS, a person reads and inserts only their
  own rows, immutable; a trigger accepts only the draft's current version while ready). Only a
  recipient may dismiss (403 otherwise); stale version 412; a draft that is not ready 409; other
  tenant 404; a repeat returns the same dismissal. It removes the item from that person's queue
  for that version only: other recipients still see it, and an edit (a new version) offers it
  again. `WorkQueueItem.dismissVersion` carries the version to send.
- **Distinct effects:** reading the queue writes nothing. Dismissal writes only the dismissal
  and its audit event (`plan_draft.queue_dismissed`). Applying (unchanged, ADR-0059) closes the
  item for everyone and creates proposed tasks. None starts a run.

## Consequences

- Pasting a run id, build id, full SHA or digest lands on that exact record; a rebuilt commit
  shows each build with its repository instead of one guess.
- Approval search cost grows with a tenant's request count; at expected sizes (thousands) this
  is a few indexed keyset reads. If it outgrows that, the next step is storing the rendered
  title at request time (API and worker) with a backfill, not a separate search service.
- Search results carry two new context fields and `identifier`; clients that parse with the
  contract get them, and `SearchKind` has two more values.
- The work queue has a ninth kind of item; filters and the push text table list it.

## Verification

`tests/integration/identifier-search.api.test.ts` (run by UUID, deployment and builds by full
SHA, two builds of one digest, approval older than 205 newer ones, legacy target, wildcards,
unknown digest, identical SHA and digest in another tenant, opening each result),
`tests/integration/plan-queue.api.test.ts` (generation with the creator away, outside the
newest 50, two ready drafts, cancelled generation, dismissal by one recipient and its negative
cases, edit re-offers, routing on suspension, apply in another session, stale objective, the
database guard), unit tests `apps/api/src/search/{ranking,identifier}.test.ts`,
`packages/contracts/src/plan-queue-link.test.ts`.
