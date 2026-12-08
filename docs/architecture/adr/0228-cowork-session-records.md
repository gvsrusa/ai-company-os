# ADR-0228: Cowork session records

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 14 "Resume two independent, project-scoped Cowork sessions"
  (`docs/design/cowork/BATCH3.md` §14 and its "09" follow-up, `docs/design/cowork/DECISIONS.md`
  §2–3), decided under the founder's delegation.

## Context

A founder works on several things at once and needs to come back to each conversation where they
left it: its own history in a stable order, the records it was about, and the text they had not
sent yet. Two conversations with similar titles in different projects must never bleed into each
other, a retry after a lost answer must not post twice, a message written while another tab moved
the conversation on must not be silently appended out of context, and losing access must take the
conversation (titles, snippets, drafts) off the screen. Private folder attachments depend on a
qualified private delivery path (slice 09), which no deployment has today.

## Decision

1. **A session is personal and project-scoped.** `cowork_sessions` (migration 0208) belongs to
   one project of one company (composite FK to `projects`) and one owner (FK to `memberships`).
   RLS shows a session only to its owner while an active member, and never once it carries a
   deletion marker. Reads need `project.read`; create, append, draft and delete need
   `task.write` (auditors read their own, which they cannot create). Shared history, streaming
   turns, interjection and cross-conversation disclosure are later slices.
2. **Ordered, append-only history.** `cowork_session_messages` is unique on
   `(session, sequence)` and `(session, author, client_message_id)`; messages and references
   refuse UPDATE. The append locks the session row, then: an existing message with the same
   client ID and the same SHA-256 of the canonical `{body, references}` is returned as is (200,
   `replayed`); the same ID with other content is refused (422 `idempotency_key_reuse`);
   `expectedRevision` different from the session's revision is refused (412, ETag = revision);
   otherwise the next sequence is allocated in that transaction (201). The session revision is the
   last sequence.
3. **References are pointers, not authority.** A message may reference up to ten records: an
   objective of the same company, or a task, run or plan draft of the same project, checked under
   the caller's RLS at send time (another project's or tenant's record is refused as if missing).
   Every read resolves each reference again: `retained` (title and state shown) or `inaccessible`
   (kind and id only). `expired` and `unavailable` are reserved for pinned attachments. Nothing in
   a session can start, resume or approve a run.
4. **Recoverable draft.** `cowork_session_drafts` holds one person's unsent text, references,
   client message ID and the revision it was written against, versioned with If-Match. Sending a
   message with the draft's client ID clears it. A stale send keeps the text (saved as the draft),
   shows the messages after the draft's base revision and requires a second, explicit send.
5. **Cursors.** Recents (company) and project lists are keyset-paged by last use with signed
   cursors bound to caller, tenant and list; history windows (newest first, `olderCursor`) are
   bound to caller and session, so a sibling session's or another tenant's cursor is
   `invalid_cursor`. `after=<sequence>` reads what arrived since.
6. **Deletion, retention, holds and restore.** `DELETE /v1/cowork-sessions/{id}` inserts a
   content-free marker (`cowork_session_deletions`), hiding the session at once.
   `public.cowork_session_purge(tenant)` (owner-run, under `app.definer =
'cowork-session-maintenance'`) deletes marked sessions and sessions unused for 30 days (after
   marking them) unless an operator hold (`cowork_session_holds`) applies, drops drafts untouched
   for 30 days and drops markers 90 days after purge. Running it on a restored copy before
   serving reapplies every marker it holds; a restored row is hidden by its marker even before.
7. **Folder attachments are off.** The detail read reports `folders.available = false` with the
   reason; the UI shows it and offers no folder control until a 09 path is qualified.
8. **Web.** `C/cowork/sessions/` (recents grouped by project, start form) and
   `C/cowork/sessions/[sessionId]` (Panes: history, composer, recents pane). Pages are dynamic
   reads with no browser cache; the composer is keyed by person and session so an account switch
   never shows the previous person's text. The landing gains a "Sessions" tab.

## Consequences

- No claim is made for any deployment's purge schedule, managed-backup expiry or residency: the
  purge must be scheduled at least daily to meet the 7-day ceiling, and marker export across a
  backup boundary is an operator procedure, both to be evidenced per deployment.
- A session has no shared members; sharing needs its own versioned, permission-checked records.
- Appends never charge planning; an explicit plan is drafted through the slice 04 composer.
