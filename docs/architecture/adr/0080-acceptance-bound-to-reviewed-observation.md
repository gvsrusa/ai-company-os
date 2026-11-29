# ADR-0080: Acceptance bound to the reviewed pull request observation

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** WORK-002 (human acceptance), WORK-004 (requirement trace), CAP-007
  (provider delivery), NFR-002 (tenant isolation)
- **Amends:** ADR-0073 (acceptance receipts)

## Context

ADR-0073 froze a receipt when a task is accepted, but it chose the pull request **at submission
time**: the reviewed run's latest one, or the task's latest. A reviewer could read head A, leave
the page open, and submit after a refresh recorded head B, a failed rerun at A, or a second pull
request. `If-Match` protects the task version, not the pull request on the screen, so the receipt
could name a head and CI result nobody reviewed.

Capability publication (CAP-007) accepts the provider task through a separate path. It read the
task without a lock, checked the named reviewer, then moved the task on `state = in_review`
alone. A criteria edit or reviewer change committed in between left a receipt of a version that
was never the one moved, or an acceptance the new reviewer never gave.

## Decision

1. **The pull request carries an observation digest.** `PullRequest.checksObservationSha256` is
   `sha256` of a canonical, versioned array: head SHA, checks status, the commit the checks were
   read for, coverage, reported total and the check runs (id, name, status, conclusion, URL) in a
   stable order. The time of the read is excluded: a refresh that sees the same result is the same
   observation. It is computed on read; nothing new is stored on `pull_requests`.
2. **An acceptance may name what was reviewed.** `TaskTransitionRequest.reviewedPullRequest`
   (`pullRequestId`, `headSha`, `checksObservationSha256`) or `noPullRequestReviewed: true`, on
   acceptance only and never both (400). Inside the acceptance transaction, after the task row is
   locked (`FOR UPDATE`) and its version checked, the pull request is read `FOR SHARE`:
   - not a pull request of this task (another task, or invisible under RLS because it belongs to
     another tenant): 404 on `reviewedPullRequest.pullRequestId`;
   - a reviewed run is named and the pull request is not that run's: 400 on the same field;
   - a different head, or the same head with a different digest: **409
     `review_observation_stale`**, with `detail` and the field error saying what changed (old and
     new head, or the new CI status at the same head). Nothing is written: no move, transition,
     receipt, citations or knowledge entry.
     The share lock means a CI refresh running concurrently either commits first (and is seen
     here, so the acceptance is refused) or waits until the acceptance commits.
3. **The receipt says how its pull request was chosen.** Migration 0067 adds
   `task_acceptance_receipts.pr_selection` (`reviewed` | `none_reviewed` | `not_stated`) and
   `pr_observation_sha256` (the frozen digest whenever the receipt has a pull request).
   `reviewed` freezes the validated row; `none_reviewed` stores no pull request even if the task
   has one; `not_stated` (an older client, or the workflow) keeps ADR-0073's latest-pull-request
   rule, labelled as such. A check constraint ties the values together (`reviewed` needs the pull
   request and digest and a review source, `none_reviewed` has no pull request), and the insert
   trigger now refuses a receipt without a selection, so NULL means "written before 0067".
   `AcceptanceReceipt.pullRequestSelection`, `pullRequest.checksObservationSha256` and the trace's
   `pullRequestSelection` expose it.
4. **The web form names the pull request.** The task page's accept form lists the task's pull
   requests with head and checks as shown (default: the latest run's latest one) plus "I did not
   review a pull request", and submits the id, head and digest. A stale observation shows the API
   message on that field; the re-rendered page shows the current observation to review.
5. **Capability publication locks the provider task once.** The delivery reads the provider task
   `FOR UPDATE` before the reviewer and design checks; the workflow move re-reads it under the
   same lock and updates only at that version, so the receipt names exactly the version and
   criteria that were moved. A concurrent edit (which also locks the row) either lands first and
   is seen by the reviewer check and the receipt, or waits and then fails its `If-Match`.
   Publication still succeeds while a different reviewer is named or a design re-review is
   outstanding; the task then stays in review with no receipt. The human transition path also
   locks the task row now, as the task edit does.

## Consequences

- A reviewer's acceptance cannot silently attach to a head, CI result or pull request they did
  not see. Explicit "no pull request" acceptances remain possible and are told apart from clients
  that say nothing.
- Any change in check runs at the same head (a rerun, an added check, coverage change) asks the
  reviewer to look again, even when the overall status is the same. A pure re-read does not.
- Clients that never send a selection keep working; their receipts say `not_stated`.
- The digest is not a GitHub identifier; it identifies the platform's stored observation and is
  recomputed by the same function in the API.

## Tests

`tests/integration/acceptance-pr-selection.api.test.ts` (moved head, failed rerun at the same
head, a refresh in flight, a second pull request, legacy client, explicit no pull request,
another task / run / tenant, database shape),
`tests/integration/capability-delivery-receipts.api.test.ts` (workflow receipt in detail and
trace, named-reviewer hold, criteria and reviewer races, retry, lock, other tenant), and the
publication journey in `tests/integration/reuse.api.test.ts` and the design hold in
`tests/integration/design-system.api.test.ts`.
