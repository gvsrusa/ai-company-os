# ADR-0181: Knowledge corrections in My Work, and where a follow-up task came from

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0051 (work queue), ADR-0173 (accepted work to revisit), ADR-0176 (reviewing
  accepted work after a knowledge correction)
- **Requirements:** KNW-003 / KNW-009 (provenance and freshness), WORK-005 (task lifecycle),
  NFR-002 (tenant isolation)

## Context

ADR-0176 lets teammates record one shared decision on each "Accepted work to revisit" row, but
only after they open the corrected version. Nobody is told which version to open. ADR-0176 also
records the follow-up task's provenance without showing it anywhere on the task.

## Decision

**Work-queue kind `knowledge_correction`.** `GET /v1/tenants/:tenantId/work-queue` gains one item
per corrected knowledge version with accepted work nobody has reviewed for the current
correction. The item is derived on every read and nothing is recorded
(`apps/api/src/knowledge/correction-queue.ts`, one SQL statement under the reader's RLS). A
version is eligible on the same terms as the ADR-0173 rows and the ADR-0176 decision key:

- A superseded version counts only when every step of its successor lineage is readable and the
  last step is the head. An invalidated version counts when the version is readable and its
  invalidation has a time.
- An acceptance counts when its own `reviewed_run_id` has a committed receipt of the version for
  the same task, and the acceptance predates the correction. Another run of the task, or a run
  whose searches predate receipts, never counts.
- An acceptance counts only while no decision exists for the key (version, acceptance, lineage
  head or the version itself, head invalidated). A decision by anyone removes it for every
  teammate. A new head, or an invalidated head, is a new key and reopens it.

Visibility is applied before anything is counted, so a restricted version or intermediate
successor hides the item and its count from members. Items go to roles that may decide
(`task.write`: owners, admins, members), with actor `role: member`.

- `record` is `{ type: 'knowledge_item', id, title }`.
- `knowledgeCorrection` holds the correction kind, the head the decisions bind to, whether the
  head is invalidated, the correction time and `outstanding` (the number of undecided
  acceptances).
- `waitingSince` is when the current correction came about: the head was written, the head was
  invalidated, or the version itself was invalidated. A reopened item therefore waits from the
  later event.

**Project filter.** With `project`, only acceptances of that project's tasks are counted, and the
item belongs to that project. Without it, the item belongs to the single project its outstanding
acceptances share, or to no project when they span several.

**Opening the rows.** The link is `{ resource: 'knowledge', id, anchor: 'accepted_work',
companyId, projectId? }`. `queueLinkPath` makes it
`/t/:tenantId/c/:companyId/knowledge/:id?review=undecided[&project=…]#revisit-h`.
`GET /v1/knowledge/:knowledgeId/accepted-work` gains `review=undecided` and `project`, applied
before the count and the page. The list that opens therefore has exactly `outstanding` rows. The
item is never pushed. Its lock-screen text exists only so the text table stays complete.

**Follow-up origin.** `GET /v1/tasks/:taskId/knowledge-origin` (`project.read`,
`TaskKnowledgeOrigin`) answers for a readable task, and is 404 otherwise. It returns the ADR-0176
decision that created the task, the acceptance it reviews (as the receipt froze it, plus the
accepted task now), the correction it was decided against, and `stillCurrent` (whether the
version is still corrected exactly so).

The origin is resolved as the current reader. It is `null`, with no hint, unless the reader can
read all of the following:

- the decision (knowledge_acceptance_reviews RLS: the version and the head it names);
- the version's whole lineage now (a restricted version or successor hides it);
- the accepted task.

The task's own fields stay what the person wrote. The task page shows a "Why this task exists"
section only when the origin is present.

## Consequences

- A founder sees, in My Work, which corrected versions still have unreviewed accepted work, and
  how many rows. The link opens exactly those rows.
- A teammate who can open the follow-up task but cannot read the restricted lineage sees the task
  as an ordinary human task, with nothing about where it came from.
- No migration: everything is derived from ADR-0160, ADR-0173 and ADR-0176 records.
