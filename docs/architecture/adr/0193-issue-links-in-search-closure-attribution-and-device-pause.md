# ADR-0193: Tracked issues in search, owner closures in Changes, and pausing one device

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (search, work changes, notifications), contracts, database, web
- **Amends:** ADR-0115 (pull request references in search), ADR-0110 / ADR-0135 (company
  Changes), ADR-0097 (closing a run whose outcome is unknown), ADR-0058 / ADR-0141 / ADR-0142
  (browser push, notification devices, delivery explanations)
- **Requirements:** WORK-003 (tracker sync), WORK-005 (task lifecycle), NFR-002 (tenant isolation)
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. The palette resolves pull request references, but a teammate who has a GitHub issue URL has
   to know the task's internal title to reach it, although `tracker_links` already stores the
   repository, issue number, URL, task and sync state.
2. An owner's closure of a run whose outcome was unknown (ADR-0097) records the decision in
   `run_abandonments` and writes one `RUN_FAILED` event marked `abandoned: true`. Company
   Changes labelled every terminal run event as the agent's, so a returning teammate read the
   owner's administrative closure as an observed agent failure.
3. Silencing one browser for a meeting meant turning its notification kinds off and choosing
   them again afterwards.

## Decision

### 1. Tracked issues in the tenant search

- New search kind `issue` (also project-scoped): one result per `tracker_links` row, id = the
  link id, title `owner/repo#n`, opened on its task's tracker section
  (`/task/{taskId}?tab=evidence#tracker-h`). `SearchResult.issue` carries the repository, number,
  stored URL, the task with its current title, the last recorded sync status and time,
  `needsSync`, and the id of the link's open conflict (null when none is open).
- Found only by a reference, never by text: an issue URL
  (`https://github.com/o/r/issues/n`, case-insensitive, optional trailing slash, query or
  fragment), `o/r#n`, a bare `#n` (every visible repository), or the link id. An issue URL is read
  by the `issue` kind only; `o/r#n` and `#n` are read by both `issue` and `pull_request`, and the
  palette labels each match "Issue" or "Pull request". A pull request URL never finds an issue.
- Stored rows only, under tenant RLS, with the project filter in the WHERE before ranking and
  paging; no GitHub client is built and no sync is attempted, so a match works offline and an
  untracked issue or malformed URL returns nothing.

### 2. Owner closures in company Changes

- The `run_outcome` entry of a terminal event is attributed to a person exactly when the event is
  `RUN_FAILED` with the jsonb boolean `abandoned: true` and the same tenant's `run_abandonments`
  row for that run exists (its primary key is per run, so the join cannot duplicate entries).
  Then `actorType` is `human`, `actorId` is `decided_by`, and the detail's new
  `closedBy: { userId, decidedAt, remoteOutcome: 'unknown' }` is set; otherwise `closedBy` is null
  and attribution is unchanged. Free text, a string flag or a mark without a decision record do
  not count.
- The entry keeps its source (`run_event`, the event id), timestamp, cursor position and review
  mark. The separate task transition stays as recorded: present only when the closure moved the
  task (ADR-0093). The page reads "Closed by {owner} · remote outcome unknown" and links to the
  run's recorded decision (`#abandon-h`). Reading Changes writes nothing and starts no recovery.

### 3. Pause one notification device until a chosen time

- Migration 0176: `push_subscriptions.paused_until timestamptz` (null for every existing row;
  check `paused_until > created_at`), with a column grant; the caller-scoped update policy keeps
  it the owner's alone.
- `PUT /v1/me/push-subscriptions/{id}/pause` (`PushSubscriptionPause { until }`, at least a minute
  ahead and at most `PUSH_PAUSE_MAX_DAYS` = 30 days by the server's clock, else 400
  `validation_failed`) and `DELETE …/pause` (resume now); both return the device. Another
  member's or tenant's device is 404. `PushSubscription.pausedUntil` is the end of a pause still in effect (null once it passed); a
  re-subscription of the same browser keeps it. The kinds are never touched.
- The sender checks the pause twice per attempt: on the claimed row before any eligibility work,
  and again with the live kinds right before the request (every backoff retry included), each by
  the database clock. A paused delivery is finished as `skipped` with reason `device paused`,
  explained as the new state `skipped_device_paused`; the device history therefore tells it from
  a failed send. Skips are final, so resuming (early, or the end passing) alerts only episodes
  planned afterwards; the one-hour delivery lifetime is unchanged. A delivery already handed to
  the push service keeps its outcome. Planning is unchanged, so the queue item stays in My Work.
- Web: "Pause until…" (a length of 30 minutes to 7 days, turned into one absolute end when the
  person confirms), "Change pause" and "Resume now" in My notification devices; a paused device
  shows "Paused until …".

## Consequences

- One more search kind for clients that switch over `SearchKind`; one more delivery state.
- A delivery planned during a pause but not processed before the pause ends (the sender down for
  the whole pause) is sent if it is still within its hour, like any other delayed delivery.
- No new provider call, no new table; one nullable column.
