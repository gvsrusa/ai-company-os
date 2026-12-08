# ADR-0230: Team messages, delegation and revisions

- **Status:** Accepted (17a: human-steward mail with artifact and run-file references; agent
  senders and private-pin attachments not yet offered)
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
- **Not yet offered:** agent senders resolved from a run's authenticated execution context (no
  run-authenticated API path or tool exists yet; 17b wires it with child reservations), and
  private-pin attachments. Starting child work stays a separately admitted action (17b).
- 17b/17c extend this ADR for delegation, staged revisions and seats; 14f may consume the
  recipient identity.
