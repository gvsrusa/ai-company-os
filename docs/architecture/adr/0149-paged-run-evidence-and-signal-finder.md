# ADR-0149: Paged run evidence in the inspector, and the signal finder

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0052 (tenant search), ADR-0122 (pre-publication reports), ADR-0137 (repeated
  refusals), ADR-0146 (palette modes), ADR-0041 (signal recurrence)
- **Requirements:** RUN-005 (execution trace), OPS-004, WORK-001, NFR-002 (tenant isolation)

## Context

1. `GET /v1/agent-runs/:runId/events` returns at most 500 events. The run inspector read one
   page and derived the pre-publication test reports, the publication conflict and the
   repeated-refusal links from it. On a long run the evidence that explains a failure could sit
   after event 500 and disappear from the explanation.
2. The company signal list stops at 200 rows, and the command palette had no signal kind. A
   founder who remembers the reported title or a signal id of a recurring production problem had
   no route back to that occurrence, its remediation task and its change records.

## Decision

### Run timeline in pages

- `RunEventsQuery` gains `limit` (1–500, default 500). `RunEventList` adds `position` (events at
  or before `after`), `next` (the `after` that continues: the last item's sequence, or the given
  `after` when empty), `hasMore` and `previous` (the `after` of the previous page of the same
  size, null on the first). Pages are keyed only by the immutable `(run, seq)` identity, so
  sequence gaps are tolerated and an event appended while someone pages appears after the last
  sequence they saw. Nothing is repeated or skipped.
- New `GET /v1/agent-runs/:runId/evidence` (`RunEvidence`, `run.read`) resolves outcome evidence
  over the whole timeline. It returns pre-publication reports (at most 20, by sequence), the
  first publication conflict and the terminal event. It also returns the refused calls cited by
  a `RUN_FAILED.repeatedRefusal` (at most 50, deduplicated). Each cited event comes with a
  `place`: its 1-based position and the `pageAfter` of the fixed 500-event inspector page that
  holds it. A cited sequence that this run never recorded comes back with `place: null`; it is
  not dropped. Citations are resolved only within the selected run, under the reader's tenant
  (RLS plus an explicit `tenant_id`). A historical failure that recorded only `seqs` still
  resolves to those recorded sequences. Its `tool` and `code` are null.
- Both reads are bounded queries over stored rows (`RunEvidenceService`, new controller; the old
  `RuntimeService.runEvents` is removed). They make no Temporal, worker, model-provider or GitHub
  call. The integration test spies on the Temporal workflow client and the GitHub factory to
  check this.
- Web: the inspector reads `?after=` and shows one page of "What happened". Rows are numbered by
  timeline position, and Earlier/Later links page through. The test reports table, conflict
  section, "Why it stopped" (the terminal event) and "Refused calls" come from the evidence read.
  Each item links to `?after=<pageAfter>#event-<seq>`, or to the anchor when the event is already
  on the current page. An uncited sequence reads "sequence N (not recorded for this run)".

### Signal finder and the `signal` kind

- `signal` joins `SEARCH_KINDS` (`project.read`, the signal page's own read). In the mixed search
  an exact signal id finds it. Reported-title text finds it only with `kind=signal`, so mixed
  results are unchanged. `SearchResult.signal` (`SearchSignal`) carries kind, severity, status,
  received and closed times, the remediation task, the change-record count, `previousSignalId`
  and `recurredAsId`. It is null for every other kind.
- New `GET /v1/tenants/:tenantId/signal-search` (`SignalSearchQuery`, `.strict()`, `project.read`)
  finds signals by exact id or reported title. Title text needs at least 2 characters and LIKE
  metacharacters match literally. The search can be kept to a company (404 when not visible), a
  status and/or a severity. Text or at least one filter is required. Every filter is in the
  WHERE, before ranking and the keyset. Order is title tier, then received time (newest first),
  then id. The keyset cursor is sealed to tenant, reader, text and every filter, so a changed
  filter, changed text or another reader gets 400 `invalid_cursor`. A filter-only listing uses
  `match: 'state'`.
- Each occurrence is its own result and page. A closed occurrence and its recurrence are both
  addressable, each naming the other. An unassigned signal carries no application or project in
  its context; it is never attributed. Reporter titles are plain text everywhere.
- `SignalDetail` adds `recurredAsId`. The signal page shows "Recurrence of" and "Recurred as"
  links.
- Web: a Signals palette mode with Company, Status and Severity filters and "Show more signals".
  Each row shows company, application (or "Unassigned"), kind, severity, status and time, the
  remediation task, the change-record count and the recurrence links.

No migration: the existing `run_events (tenant_id, run_id, seq)` unique index and the
`signals_company_idx` index serve these reads. Statement timeout 2 s for the signal finder.

## Consequences

- A run's explanation no longer depends on which page was read. Each cited event opens on the
  page that holds it.
- Signals are findable at any age without raising the 200-row list cap.
- The inspector makes one more bounded read per view (the evidence read).
