# ADR-0116: Observed pull request closes, reopens and merges in "Changes since"

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0110 (company "Changes since"), ADR-0071 (ordered pull request reads),
  ADR-0082 (external merge observation)
- **Requirements:** WORK-001, INT-002, INT-011, NFR-002 (tenant isolation), PRD §18 (real
  observed states only)

## Context

"Changes since" (ADR-0110) shows a pull request opening and its CI check evidence. When a
teammate merged or closed it on GitHub, the refresh path updated `pull_requests.state` in place,
so a founder returning the next morning had to open each pull request to discover it. The
stored row keeps only the latest state; nothing recorded that, or when, it changed.

## Decision

- **Record (migration 0103).** `pull_request_state_changes`: one immutable row per observed
  change of a tracked pull request's state (`from_state` → `to_state`, never equal), with
  `observed_at` (when the read that observed it started, the ADR-0071 ordering key), what GitHub
  reported with it (`provider_head_sha`; for a merge only, `provider_merge_commit_sha`,
  `provider_merged_at`, `provider_merged_by` — a login, provider text, never a platform
  identity), `via` (`refresh` or `approved_merge`) and who caused the read (`actor_type`
  `human`/`service`, `actor_id`). Composite `(tenant_id, company_id, pull_request_id)` FK,
  ENABLE + FORCE RLS (`auth.current_tenant_id()` AND `auth.is_active_member()`), runtime
  `SELECT, INSERT` only, an immutability trigger, and a `(tenant_id, company_id, created_at, id)`
  index for the feed window.
- **When.** In the same transaction as the write that wins, and only when the stored state
  changes. A refresh first locks the pull request row (`SELECT … FOR UPDATE`) and compares
  GitHub's state with that locked row; a racing refresh waits for the lock and then compares with
  what the first one committed. A read that loses the ADR-0071 ordering (it started before the
  stored read) writes nothing and records nothing. An approved merge request that GitHub reports
  merged (platform merge or ADR-0082 external merge) records the change the same way
  (`via = approved_merge`), since it sets the stored state to merged and a later refresh would
  otherwise see no change.
- **Webhooks only ask.** A `pull_request` delivery still only flags the pull request for
  refresh (`needs_refresh`); its payload is never trusted for state. The change is recorded by
  the refresh that follows (a person's, or the reconciler's as the tenant service principal).
- **Legacy history.** Pull requests that existed before migration 0103 get no rows. Their stored
  state is the baseline the next observation compares with; no change is inferred that no read
  recorded.
- **Feed.** "Changes since" adds source `pull_request_state_change` with kind
  `pull_request_state` (detail: number, from, to, observedAt, headSha, mergeCommitSha,
  mergedAt, mergedBy, via), ordered and windowed by the row's insertion time like the other
  sources, under the pull request's task and project, so company and project filters, the fixed
  upper bound and `(at, source type, id)` paging apply unchanged. The entry's actor is whoever
  caused the read; the merger GitHub named is separate detail.
- **Web.** The entry reads "Pull request #N: GitHub reported merged / closed / reopened", links
  to the pull request on the task's evidence tab, and notes the merger GitHub named and the merge
  commit (or the head for a close or reopen) and when and how it was read. Only a merge gets an
  outcome badge. Provider text is rendered as plain text.

## Consequences

- A founder sees merges, closes and reopens next to the opening and CI evidence of the same
  pull request, with who refreshed kept apart from who merged.
- A change that happened and was undone between two reads (closed then reopened) is not seen;
  the record is of observations, not of every GitHub event.
- GitHub's pull request API names who merged, not who closed; a close names only the reader.

## Verification

`tests/integration/pull-request-state-changes.api.test.ts`: repeated merged refreshes record
one change (merger from GitHub, actor the refresher, observed time, provider revision, feed
entry); close → reopen → close records three changes without merge facts; a stale open read
finishing after a newer merged read records nothing; a newer merged read committing after an
older open read records once; a webhook only flags (nothing recorded until the refresh, which
reads GitHub's state, not the payload's); project and company filters; equal timestamps with the
pull request opening page identically one and three at a time; another tenant 404, suspended
member 404, auditor 403 on refresh (feed read allowed), rows immutable.
`tests/integration/merge-mode.api.test.ts`: external and direct approved merges record one
`approved_merge` change, not repeated on replay.
