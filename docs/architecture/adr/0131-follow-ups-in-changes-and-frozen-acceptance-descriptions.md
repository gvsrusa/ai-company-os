# ADR-0131: Follow-up creation in "Changes since"; the accepted task description frozen on the receipt

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0126 (follow-up tasks; requirement decisions in "Changes since"), ADR-0124
  (acceptance summary rebuild), ADR-0073 (acceptance receipts), ADR-0110 (company "Changes
  since")
- **Requirements:** WORK-001, WORK-004, KNW-005, NFR-002 (tenant isolation), PRD §18 (no fake
  activity)

## Context

1. **Follow-ups were invisible in the feed.** ADR-0126 records who created a fresh follow-up
   task on an agreed successor for started work of the replaced predecessor
   (`task_follow_ups`). The successor's page showed it, but the company "Changes since" feed
   read requirement decisions and carry-forwards, not follow-ups. A teammate catching up could
   not see that new work had been created for a replaced requirement, or open it.
2. **A rebuilt summary lost the description.** The summary written with an acceptance includes
   the task description. A summary rebuilt after a recorded ingestion failure (ADR-0124) said it
   omitted the description, because the receipt never captured it and the live task may have
   changed since. The description often carries the scope behind a short criterion.

## Decision

### 1. Follow-up creation in "Changes since"

- **Source** `task_follow_up` (kind `task_followed_up`), read from the immutable
  `task_follow_ups` row: its id is the entry's identity and its `created_at` the entry's time.
  It is windowed, filtered by the record's project and ordered and paged by the existing
  `(at, source type, id)` cursor under the session's fixed upper bound.
- **Entry.** The actor is the person who created it (`created_by`). `task` and `subject` are the
  new task (it groups under the new task and links to it). `detail` names the original task it
  follows (`follows`: id, title), the successor (id, key, the version the follow-up recorded)
  and the replaced predecessor (id, key). Titles and keys are current display values, as in the
  rest of the feed.
- **Task creation only.** The entry states that a task was created. Acceptance, runs and cited
  evidence stay with the original task; the entry adds nothing to the successor's coverage.
- **Index** (migration 0118): `task_follow_ups (tenant_id, company_id, created_at, id)`.
- **Web.** The entry reads "Created on REQ-2 as a follow-up of “Original”", with the note that
  REQ-1 was replaced by REQ-2 (at its version) and the original task keeps its runs, acceptance
  and evidence, and links "Open original task" and "Open REQ-2". Titles render as plain text.

### 2. The accepted task description, frozen on the receipt

- **Column** (migration 0118): `task_acceptance_receipts.task_description` (≤ 10,000 characters,
  the task limit). Every receipt written from now on records the description as it read in the
  acceptance transaction (the reviewed version), `''` when the task had none. An insert trigger
  refuses a new receipt without it, or whose text differs from the task row in that transaction.
  The receipt stays immutable.
- **Legacy receipts.** Receipts written before 0118 have `NULL`: never captured. Nothing is
  backfilled from the live task, because today's wording may not be what was accepted.
- **Both summary paths.** The summary written with the acceptance uses the receipt's description
  (the same text, in the same transaction). A rebuild uses the frozen description, never the
  live task. A recorded empty description adds no description section and is not reported as
  omitted, exactly like the normal path. A legacy receipt keeps the existing omission: the
  recovery's `missing` and the summary's "Not included: the task description …" line. The
  existing UTF-8 byte budget (ADR-0120) shortens a long description and reports the shortening.
- **Concurrency.** Unchanged: rebuilds are serialized per task and deduplicated by the
  acceptance (ADR-0124), so two concurrent rebuilds write one summary.

## Consequences

- A teammate reading "Changes since" sees each follow-up creation once, with who created it,
  and can open the new task, the original and the successor directly.
- Summaries rebuilt for acceptances recorded from now on state the description the reviewer
  accepted. Older acceptances still say, accurately, that it was not recorded.
- The receipt gains one column; no existing row changes. A rebuild writes only the summary, its
  evidence links and its audit record; the receipt, assessments and task history are untouched.

## Verification

- `tests/integration/follow-up-changes.api.test.ts`: a follow-up of an accepted predecessor is
  one entry for a member and an auditor with the original task, new task, successor,
  predecessor and creator; an idempotent replay adds nothing; the successor has zero accepted
  coverage; titles are current values; a rolled-back creation leaves no task, record or entry;
  equal timestamps page identically at limits 1–3 with no duplicates; the sibling project
  filter and another tenant (404, and its own feed shows nothing).
- `tests/integration/acceptance-description-freeze.api.test.ts`: the normal summary uses the
  receipt's description; an injected ingestion failure is rebuilt with the frozen wording after
  the live description changed, by two concurrent rebuilds writing one summary, with the
  receipt, assessments, task row and transitions unchanged; auditor 403 and other tenant 404;
  an empty description is recorded as `''` and not reported omitted; a legacy (NULL) receipt
  keeps the omission and is not backfilled; a 10,000-character description is frozen and the
  summary fits the byte budget; the trigger refuses a missing or different description and the
  receipt stays immutable.
- `tests/integration/acceptance-summary-recovery.api.test.ts`: updated: a new acceptance's
  rebuild now includes the description and reports nothing missing.
