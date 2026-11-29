# ADR-0167: Check what reached GitHub after a terminal publication failure, and keep private-worker stop reports across restarts

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, api, integrations, worker (private pool client), contracts, web
- **Amends:** ADR-0122 (verified publication), ADR-0161 (start from these files), ADR-0162
  (private lease history)
- **Requirements:** RUN-012, RUN-005 (execution trace), NFR-002 (tenant isolation)

## Context

1. When a run's publication was authorized but no pull request was recorded (a lost lease, a lost
   provider answer), file recovery refuses with `publication_unresolved` and tells the founder to
   inspect GitHub. The lease timeline (ADR-0162) shows what a worker _says_ it sent, which is
   diagnostic only. Nothing showed what is actually on GitHub, or whether it is the run's tested
   code.
2. The private worker retried its stop report in memory for an hour. A restart during a partition
   lost its only account of the provider writes it had attempted.

## Decision

### Check publication on GitHub (read-only)

- `packages/integrations/src/publication-inspection.ts`: `inspectPublication` reads only (branch
  commit, the branch's pull requests, the pinned base commit's recursive tree) and applies the
  comparison rules of verified publication. `pullRequestProblem` is the one pull request rule;
  `apps/worker/src/publication.ts` now delegates to it, so publication and inspection cannot
  drift. The expected tree is **computed locally** (`treeWithChangesSha`: git blob and tree object
  hashing of the base listing with the run's files as mode 100644, ADR-0164 deletions removing the
  path and empty directories). Publication's own `treeWithChanges` creates a tree object on
  GitHub and is never called. A listing that does not reproduce the base tree id, is truncated, or
  whose changes run through a file is `incomplete_response`, never a guess.
- `GitHubRepositoryService.readCommitTree` (`GET git/commits/{sha}`, `GET git/trees/{tree}?recursive=1`).
- Outcomes (exact classification): `verified` (parent is exactly the pinned base, tree equal, a
  pull request in the run's repository at the branch commit, against the destination, not closed),
  `branch_without_pull_request`, `branch_missing`, `branch_other_parent`, `branch_other_tree`,
  `pull_request_head_moved`, `pull_request_retargeted`, `pull_request_closed`,
  `pull_request_other_repository`, `provider_unavailable` (timeout, unreachable, 5xx, 429,
  401/403), `incomplete_response`. Effect: only `verified` settles it; the `branch_*` /
  `pull_request_*` mismatches are `mismatch`; a missing branch, a branch without a pull request, a
  provider failure or an incomplete answer is `unresolved`. A worker's self-report never counts.
- What is compared comes only from the run's records, under RLS: the latest `publication`
  authorization (the attempt), `WORKSPACE_PREPARED` (pinned base, destination, branch by the
  ADR-0122 rule), and the final files as publication builds them (inherited files, then the run's
  `workspace_write` / `workspace_edit` / `workspace_delete` successes, last operation wins), each
  written file re-hashed against its artifact.
- `run_publication_checks` (migration 0150): append-only dated observations
  (`authorization_seq` with a composite FK to that run's own publication authorization,
  repository, branch, outcome, expected / observed / comparison, provider detail, the pull request
  only when verified, `checked_by`, `started_at`, `checked_at` from the database clock). ENABLE +
  FORCE RLS; members read; members insert their own (`checked_by = auth.current_user_id()`); no
  update or delete. At most 100 per run.
- `GET /v1/agent-runs/:runId/publication-checks` (`run.read`, `RunPublicationChecks`: checkable
  or the refusal, the attempt, the 20 newest checks, the count) and
  `POST /v1/agent-runs/:runId/publication-checks` (`run.start`, 201 `RunPublicationCheck`).
  Refusals are 409 `publication_check_unavailable` (not ended, never authorized, a pull request
  recorded, nothing to compare, an unverified file, no active GitHub connection, too many checks),
  before any provider read. Credentials are resolved in the tenant transaction; provider reads run
  outside any transaction; the observation is inserted afterwards.
- A check never records a pull request, emits a run event, moves the task or changes the run: a
  verified match keeps the terminal history and every review requirement and only links to the
  exact pull request. File recovery still refuses an unresolved publication.
- Web: run inspector **Publication on GitHub** (separate component `run-publication-check.tsx`):
  the button (owners, admins, members), the latest observation with what it means, the link for a
  verified match, expected beside observed (phone folds both into the row), and earlier dated
  observations. Provider text is shown as plain text.

### Durable stop reports (private worker)

- `apps/worker/src/stop-report-store.ts`: before a stop report's first delivery the pool client
  writes it atomically (private temporary file, fsync, rename, directory fsync) under
  `PRIVATE_POOL_STATE_DIR` (default `~/.aicos-private-worker/stop-reports`, directory 0700, files
  0600). Only the existing report fields are stored, scoped to platform origin, pool, job and
  attempt (the file name binds the scope); never the token, job input or a request body.
  Retention: one hour from the stop (as before), at most 256 entries per scope (beyond that,
  memory only).
- The entry is dropped when the platform records it (`recorded` or `duplicate`), refuses it (a
  4xx other than 429) or the hour passes. A stopping, killed or token-rejected worker keeps it.
- On start the client resumes this platform's and pool's unexpired entries with their remaining
  time; another pool's or platform's are left alone; expired and corrupt entries (unparseable,
  invalid, or under another scope's name) are removed.
- The platform side is unchanged: the first report per attempt is kept, a repeat is
  `duplicate`, and a report never touches `pool_jobs` or the attempt, so a late report cannot
  renew a lease, change the job's result or verify a publication. No version gate is needed (the
  endpoint is ADR-0162's) and this decision does not change the private worker version.

## Consequences

- A founder can tell a lost pull request answer (verified, with the link) from a branch without a
  pull request, a moved or retargeted head, another base, or a provider that did not answer, and
  keeps every dated observation when the branch later moves.
- The expected tree depends on reproducing git's object hashing; a base listing the check cannot
  reproduce exactly is reported as incomplete rather than compared.
- A verified pull request found this way is not the run's recorded publication: it is not in the
  run's evidence, merge gates or acceptance; a person reviews it on GitHub.
- A worker host's disk now holds undelivered reports for up to an hour.

## Verification

- `tests/integration/publication-check.api.test.ts` (real API, PostgreSQL, Keycloak; the real
  GitHub adapter against an HTTP stand-in backed by a real git repository): a pull request whose
  answer was lost (verified, exact link, expected tree equal to git's), a branch without a pull
  request and the same branch after a force-push (both dated observations kept), a force-pushed
  head behind an open pull request, a moved pull request head, another parent and another target,
  a provider timeout and a missing branch; every request is a GET (zero mutations), and the run,
  its events and its pull requests are unchanged (no synthesized success); refusals before any
  read; auditor 403, another tenant 404, immutability.
- `packages/integrations/src/publication-inspection.test.ts`: tree ids match real git for
  changed, added, nested, executable, ordering edge cases and deletions; unpredictable listings;
  every classification.
- `apps/worker/src/stop-report-store.test.ts`: persisted before the first delivery, kept by a
  worker stopped while partitioned and delivered once by the next start; a lost acknowledgement
  repeated and kept once; a refusal drops it; corrupt, expired, another pool's and another
  platform's entries at startup; file and directory modes; no token or job input on disk.
- `tests/integration/pool-stop-report-restart.api.test.ts`: a separate worker process sends a
  provider write, is partitioned, persists its report and is SIGKILLed; a second worker completes
  the job on attempt 2; restarts deliver the report (its answer lost once, repeated once): one
  report on attempt 1, the completed job and its attempts unchanged.
