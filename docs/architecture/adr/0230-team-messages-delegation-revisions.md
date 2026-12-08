# ADR-0230: Team messages, delegation and revisions

- **Status:** Accepted (17a: human-steward mail with artifact and run-file references; 17b
  addendum: run-authenticated agent senders, bounded child delegations, staged results and an
  independent aggregate review; private-pin attachments not yet offered)
- **Date:** 2026-12-08
- **Owner:** database (0215), api (`team_mail`), contracts (`team-mail.ts`), web (objective Team ›
  Mail)
- **Builds on:** ADR-0201 (run mandates), Cowork 16 team board (applied-plan assignments),
  ADR-0219 (private pins, for later)
- **Source:** docs/design/cowork/BATCH4.md §17a, DECISIONS.md Batch 4 reservations (0215 / 0230,
  extended later by 17b and 17c)

## Context

Assignments of an applied plan need to tell each other things and hand over results: "the schema
is ready, build on this file". An employee can hold several assignments, so addressing an
employee would leak one assignment's mail into another. A message can ask for work, but must
never itself start, charge or approve anything. Attached results must stay the exact revision
that was sent, and losing access must stop the bytes without rewriting history.

## Decision

1. **Recipient identity is the assignment.** An assignment is `(draft_id, key)` of an applied
   `plan_drafts` row with its `created_task_id`. Sender and recipient are two different
   assignments of the same applied plan (so the same project and objective), bound with composite
   keys. The envelope also records, at send, the employee holding each assignment (launch, else
   latest run, else assignee, as the board reads it), the recipient's latest run and active
   mandate, and the acting person with their membership revision.
2. **Stewardship, evaluated every time.** A person acts for an assignment while they are its task's
   named reviewer or the sponsor of an active, unexpired mandate for it (`team_mail_steward`).
   Sending needs owner/admin/member and stewardship of the sender assignment; reading a mailbox,
   acknowledging and reading attachment bytes need stewardship of the recipient. Nothing about
   stewardship is stored; RLS shows an envelope only to its acting sender and current recipient
   stewards, and only while they are active members. Owners and admins get no implicit access to
   bodies; auditors and other board readers see no mail.
3. **Parent authority.** When the sender sponsors an active mandate for the sender task, the
   message is sent under that mandate; otherwise under their membership. Authority is _current_
   while the membership is active at the recorded revision and the mandate (if any) is active and
   unexpired. A lapsed authority blocks attachment bytes (`team_mail_authority_expired`) but never
   alters the envelope or delivery.
4. **Append-only records.** `team_mail_envelopes`, `team_mail_deliveries` (exactly one per
   envelope and recipient, with the mailbox's ordered sequence, `delivered` or `undelivered` with
   `assignment_closed`/`no_employee`), `team_mail_attachments`, `team_mail_acknowledgements` (one
   per delivery, receipt only) and `team_mail_attachment_revocations` are insert-only (immutable
   triggers). `team_mail_mailboxes` is only a sequence counter. Sends serialize per plan with a
   transaction advisory lock.
5. **Idempotent sends.** `UNIQUE (draft, sender assignment, client message id)` with the SHA-256 of
   the canonical request (recipient, body, references, related approval). The same request returns
   the original (200); a different one under the same id is refused (`team_mail_key_reused`) and
   nothing is stored.
6. **Immutable references.** At most five per message: an artifact or one recorded run-file write
   (`TOOL_SUCCEEDED` `workspace_write`/`workspace_edit` event of a run, its artifact and path), in
   both cases produced by a run of the **sender's own task** (source disclosure), with the
   artifact's digest verified against its bytes. The revision is `artifact:<id>` or
   `run:<runId>@<seq>`. An attachment read re-checks recipient stewardship, delivery, authority,
   revocation and the bytes' digest, and is served `private, no-store` in a sandboxed content type.
   Private folder pins (ADR-0219) are not offered yet: they need the qualified 09/09b read path.
7. **No side effects, no leaks.** Mail creates no run, reservation, charge or approval. A related
   approval may be linked (it must belong to a run of the sender or recipient task) and opens its
   existing decision view. Audit and outbox rows carry identities only, never bodies or run-file
   paths; the team board does not read mail.

## Consequences

- Two assignments held by one employee keep separate mailboxes; a sibling's steward sees nothing.
- Changing a task's reviewer or revoking/expiring a mandate moves mail access immediately.
- **Not yet offered:** private-pin attachments. Agent senders arrived with 17b (addendum below);
  starting child work stays a separately admitted action.
- 17b/17c extend this ADR for delegation, staged revisions and seats; 14f may consume the
  recipient identity.

## Addendum: 17b — bounded child delegation and independent review (migration 0224)

**Source:** docs/design/cowork/BATCH5.md §17b and the 17a agent-sender follow-up.

### Agent senders (17a follow-up)

- `POST /v1/agent-runs/{runId}/team-mail` authenticates the hosted worker's signed run envelope
  (as for brokered calls). The sender assignment, plan, employee, acting sponsor and mandate are
  resolved from the run; `senderKey`, `draftId`, `actingUserId` and `senderRunId` in the body are
  refused (400). The run must pass `run_effect_fence`, be its assignment's current implementing
  (non-review) run, and work under an active mandate whose sponsor is still an active owner,
  admin or member. Recipient and source-disclosure checks are the same as for a person.
- `team_mail_envelopes.sender_run_id` records the run (exposed as `sender.runId`); such rows
  have authority `mandate`, acting user = sponsor, and only the service principal inserts them
  (re-checked by `team_mail_envelope_check`). Delivery and acknowledgement confer no authority to
  start, bind or admit a child.

### Delegations

- `team_assignments`: a leader assignment of an applied plan delegates to another assignment of
  the same plan under the leader task's **active mandate** (the parent authority). Terms (child,
  scope summary and up to 20 permitted paths, cap, expiry, client request id + digest) are
  immutable; the cap must fit the parent envelope (`budget − review share`) and the expiry the
  mandate's. A steward of the leader, or the leader's run (envelope-authenticated,
  `POST /v1/agent-runs/{runId}/team-assignments`), proposes; replays return the original and a
  reused key with different terms is `team_assignment_key_reused`.
- Only the mandate sponsor or an owner/admin reviews (approve/reject) and, as a **separate
  decision**, admits. Admission locks the parent (advisory lock on the mandate, then the mandate
  row, then the delegation), requires the parent active and the child open with an employee, and
  reserves the cap only when `envelope − parent spend − Σ child charges ≥ cap`
  (`team_assignment_headroom_exhausted` otherwise). Every transition bumps `generation`
  (`If-Match`); a re-delivered admission of an admitted delegation replays (200).
- A child steward binds exactly one non-review run of the child task started after admission
  (`child-run`). Descendant spend is counted once: bound child runs are excluded from the
  parent's own spend and charged to their delegation as `max(reserved, used)` while admitted,
  then `settled + ambiguous` after settlement.
- `team_assignment_fence(tenant, run)` (SECURITY DEFINER) is called from the redefined
  `run_effect_fence`: a bound child run whose delegation is ended, expired or whose parent
  mandate is no longer active is refused (`run_effect_refused: team_assignment_inactive`), so
  removal, parent stop, expiry and revocation fence new effects immediately.
- Outcomes keep timeout, failure and removal distinct: awaiting_review / awaiting_admission /
  awaiting_run / running / **timeout** (no run event for 600 s) / succeeded / **failed** /
  **removed** / parent_stopped / expired / rejected. Reconciliation (sponsor or owner/admin)
  ends descendants of a stopped, expired or finished parent and settles each admitted one:
  settled model spend, plus held or unknown-outcome charges kept as **ambiguous**
  (`reconciliation_required`) rather than released.

### Results and review

- `team_assignment_results` (insert-only): a child steward stages a successor of a shared file
  from the bound run's verified artifact against an exact base digest (null = new file), inside
  the permitted paths. Two results for one path and base conflict; the sponsor or an owner/admin
  records an immutable resolution choosing one.
- Reading result bytes (`/v1/team-assignment-results/{id}/content`, task.write scope) verifies
  the digest and records that the viewer opened it.
- `team_assignment_reviews` (insert-only) records the aggregate decision for a leader: a
  reviewer who is an owner/admin/member and **not** the author (sponsor), a leader steward, a
  proposer or a submitter (self-review is refused, `team_assignment_review_ineligible`). Each
  selected result must be intact and opened by the reviewer (`team_assignment_result_unopened`);
  conflicting results must be resolved and the chosen one selected. The selection (result ids,
  pinned digests), per-criterion verdicts against the leader's acceptance criteria, resolved
  conflicts and a selection digest are stored immutably. Accepting requires every criterion met.

### Consequences of the addendum

- `run_effect_fence` is a shared function: 0224 copies the 0185 body and adds one `PERFORM`.
  Integrators touching the fence must keep it.
- Descendant stop propagation is explicit (reconciliation), not a background job; ambiguous
  charges stay counted against the parent until settled out of band.
- The web objective Team › Delegation leaf shows leaders, proposals, review, the remaining
  parent bound, per-delegation status and last heartbeat, staged-file conflicts and the
  independent review form, which lists each pinned result to open before deciding.
