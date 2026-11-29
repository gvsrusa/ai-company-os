# ADR-0176: Reviewing accepted work after a knowledge correction

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0173 (accepted work to revisit), ADR-0126 (follow-up tasks)
- **Requirements:** KNW-003 / KNW-009 (provenance and freshness), WORK-005 (task lifecycle),
  NFR-002 (tenant isolation)

## Context

ADR-0173 lists, on a corrected knowledge version, the acceptances whose reviewed run received
that version. Two founders looking at the list cannot tell whether either of them has looked
into a row, or what they concluded. A row needs a recorded outcome that every reader of the
row sees, and two people acting at once must not create two follow-up tasks.

## Decision

`POST /v1/knowledge/:knowledgeId/accepted-work/reviews` (`task.write`;
`KnowledgeAcceptedWorkReviewCreate` → `KnowledgeAcceptedWorkReviewResult`) records one decision on
one row:

- `no_change` with a reason (1-2000 characters), or
- `follow_up` with a human-written title and 1-20 acceptance criteria. The new task goes into the
  backlog of the accepted task's project, with `source = 'human'` and an empty description.
  Nothing from the knowledge entry is copied into it, because every teammate who can read the
  project can read the task, including teammates who cannot read a restricted version.

**Binding.** The body names the acceptance (`transitionId`) and the correction exactly as the
row showed it (`correction`): for a superseded version, the direct successor, the lineage head and
whether the head was invalidated; for an invalidated version, `{ kind: 'invalidated' }`. In one
transaction the API:

1. holds the version and every lineage step `FOR SHARE`, so a concurrent supersession or
   invalidation waits, and walks the lineage again under those locks;
2. rechecks that the reader can see the whole lineage, which hides restricted successors. If the
   reader cannot, the row is not found;
3. rechecks that the correction is unchanged, or answers 409 `knowledge_correction_changed`;
4. rechecks that the acceptance's own `reviewed_run_id` has a committed receipt of this version
   for the same task, and that the acceptance predates the correction. Otherwise the row is not
   found, and nothing is said about another run or a search made before receipts existed;
5. creates the follow-up task if there is one, then the decision row, then audit and outbox
   records. These references hold no knowledge title, body or reason.

**One decision per correction.** `knowledge_acceptance_reviews` (migration 0159) is immutable. It
has a unique index on (version, acceptance, lineage head or the version itself, head invalidated).
When a decision already exists, the API returns it with `created: false` (200) and writes nothing.
When two decisions race, the index lets only one commit. The loser's transaction rolls back, its
task with it, and the loser receives the winning decision (`created: false`). Either way exactly
one task or none exists.

**A later correction is a fresh review.** A new lineage head, or an invalidated head, is a new key.
The row is shown undecided again. Earlier decisions stay in the table as history, and the
acceptance is never changed.

**Display.** Each `KnowledgeAcceptedWorkItem` carries `review`: the decision for the current
correction, its author (`decidedBy`) and time, and the follow-up task's current title and state.
It is computed after the ADR-0173 lineage visibility check, so counts and pages still reveal
nothing hidden.

**Database guard.** A plpgsql insert trigger runs under the caller's RLS and rechecks:

- that the acceptance names the task and the reviewed run;
- that the run has a receipt of the version;
- the version's status and direct successor;
- that the head has no successor and its invalidation flag is correct;
- that the acceptance predates the correction;
- that a follow-up task was created in this transaction, by the decider, as a human task.

**RLS.** Readers must be active members and able to read both the version and the head
(knowledge_items RLS), so a restricted head hides the decision. Only owners, admins and members
may insert, and only as themselves (`created_by = auth.current_user_id()`).

**Web.** The knowledge entry's "Accepted work to revisit" table gains a Review column, which stays
visible on phones. A row shows one of:

- the decision: "Reviewed — no change needed" with the reason, or the linked follow-up task, plus
  who decided and when;
- for roles that can write, the two actions "Reviewed — no change needed" and "Create follow-up
  task", each a dialog form that starts empty;
- otherwise, "Not reviewed yet".

## Consequences

- A team can see at a glance which acceptances have been investigated for this correction.
- Follow-up tasks always carry a provenance row pointing back to the acceptance, version and
  correction. No link to the task is shown on the task page yet.
- Restricted knowledge never reaches a task default. A reason written by an owner is visible only
  to readers of the whole lineage.
