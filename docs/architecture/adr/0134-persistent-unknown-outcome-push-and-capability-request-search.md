# ADR-0134: Owner push for persistently unknown run outcomes, and capability requests in search

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, worker, contracts, database, web
- **Amends:** ADR-0093 and ADR-0104 (unknown run outcomes and their queue item), ADR-0058 and
  ADR-0109 (browser push and its retries), ADR-0052, ADR-0120 and ADR-0130 (tenant and project
  search)
- **Requirements:** OPS-003, WORK-002, CAP-004, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

ADR-0104 gives owners a work-queue item for a live run whose outcome is unknown, and ADR-0097
lets an owner close it. That item was never pushed. An owner who closed the app could miss a run
that the execution service kept failing to answer about, while its task stayed occupied.

Separately, the tenant and project search found tasks, requirements and pull requests, but not
the cross-team capability request that blocked a task. A founder who remembers the requested
outcome could not find it.

## Decision

### 1. One unknown period has a durable identity

Migration 0121 adds `run_outcome_checks.unknown_episode` (uuid) and `unknown_streak` (integer).
The existing `unknown_since` trigger sets both, and nobody writes them directly:

- Entering `unknown` starts a new period at streak 1.
- Each later unknown observation adds one. An observation is a move of `checks`; a claim alone
  does not count. This holds whether the service was unreachable or had no history, so a change
  from `UNREACHABLE` to `NOT_FOUND` stays in the same period.
- An owner's closure (`abandoned`) keeps the period. Anything else clears it: a healthy
  observation, a recovery, or the run ending by itself.
- Neither column is part of the observation revision (ADR-0097).
- No backfill. A check that was already unknown before the migration starts a period at its next
  observation; its earlier history is not guessed.

### 2. Eligibility is committed with the observation

When the reconciler writes an unknown observation and reads back streak 2, the same transaction
records `agent_run.outcome_unknown_persisted` and emits the outbox event
`RunOutcomeUnknownPersisted` (`{ runId, taskId, episode }`). This happens once per period: later
observations of the same period, and a lost lease, emit nothing. One transient failure (streak 1)
emits nothing.

### 3. Push kind `run_outcome_unknown`, off by default

- `run_outcome_unknown` joins `PushKind` (up to 12 kinds). No existing subscription gains it, and
  the web opt-in leaves it unchecked for a new browser (`optIn`). Label: "Run outcomes still
  unknown (owners)".
- Its deliveries are about an `agent_run`. The episode is `outcome_unknown:<period>`, enforced by
  the widened `push_deliveries` checks. The existing unique (subscription, episode) gives one
  delivery per subscription per period, so a relay replay plans nothing new.
- The planner (apps/worker `push-plan.ts`) plans only while the run is still in that very period,
  through the shared `persistentUnknownOutcome` helper (packages/database `outcome-unknown.ts`).
  It plans for active owners only.
- The sender re-checks everything before each attempt and each 429/503 retry:
  - the subscription still exists and still asks for the kind;
  - the subscriber is an active member;
  - `WorkQueueService.item` still gives them the owner-only `run_outcome_unknown` item;
  - the run is still in the period the episode names.

  So a recovery, a healthy look, a manual closure, a demotion, a suspension or an unsubscribe
  during backoff suppresses the retry. A healthy interval ends the period, and a second
  sustained incident is a new period that alerts again.

- The text is generic ("A run’s outcome is still unknown in <company>."). The click opens the
  run's outcome panel (`/t/<tenant>/run/<id>#outcome-unknown-h`) and nothing else.

### 4. Capability requests in the tenant and project search

- `capability_request` joins `SEARCH_KINDS` and `PROJECT_SCOPED_KINDS`. It requires
  `catalog.read`, the same action as the detail route `GET /v1/capability-requests/:id`; RLS
  applies on top.
- What it matches:
  - an exact id;
  - the title, ranked exact, then prefix, then contains;
  - the requested outcome, as the new match tier `outcome`, ranked after every title match.

  LIKE metacharacters are matched literally. Each request appears once, and a title match wins
  over an outcome match in the same request.

- With `projectId`, the search keeps only requests whose recorded `requester_project_id` or
  `provider_project_id` is that project. The filter is in the WHERE, so it applies before ranking,
  per-kind caps and paging.
- Results cover every state, closed and consolidated requests included.
  `SearchResult.capabilityRequest` carries:
  - the state;
  - both project ids and names (the context names the requester's project);
  - `consolidatedIntoId` (the request keeps its own id and page, and the existing detail view
    links to its primary);
  - the matched field;
  - for an outcome match, a plain-text excerpt.
- The palette groups these results as "Capability requests" and opens `/t/<tenant>/cr/<id>`. The
  hint reads "company · requester → provider · state" and says when the request is consolidated.
  The excerpt is rendered as text.

## Consequences

- An owner can opt one browser in to hear about runs that stay unknown. One blip never alerts,
  and an alert is never repeated within one period.
- The reconciler's unknown write now reads back its row (`RETURNING`). Nothing else changes about
  its schedule.
- Search callers must accept the new kind, the `outcome` match value and the
  `capabilityRequest` field (null for every other kind).

## Verification

- `tests/integration/run-outcome-push.api.test.ts` covers:
  - not opted in;
  - one blip;
  - unreachable then no history as one period;
  - replay;
  - admins and another tenant never planned;
  - payload;
  - an ended period skipped;
  - a second incident alerts again;
  - recovery, closure, demotion, suspension and unsubscribe during 429 backoff;
  - a still-current period sending on retry.
- `tests/integration/capability-request-search.api.test.ts` covers:
  - outcome-only matches from either project;
  - an unrelated project and another tenant (by text and id, and a 404 for its project);
  - filtering before the cap;
  - title over outcome;
  - identical titles;
  - literal `%` and `_`;
  - closed and consolidated requests;
  - exact id.
