# ADR-0226: Reviewed file batches: stage, publish, reconcile

- **Status:** Accepted (production write-back not yet qualified)
- **Date:** 2026-12-07
- **Owner:** database (0207), api (`file_batches`), worker-execution (`folder_batches`), private
  worker (`folder_batches`), contracts, web (Worker pools › Folder write-back, File batches)
- **Builds on:** ADR-0219 (folder grants and roots), ADR-0195 (installation identity)
- **Source:** docs/design/cowork/BATCH3.md §10, the §09 bullet of "Batch 2 follow-ups",
  DECISIONS.md §2–3

## Context

Cowork slice 10 lets a project change files in a registered private folder: move, merge and
delete. A wrong publication destroys customer data on a machine the platform does not control, so
every change must be reviewed, revision-checked, confined to the granted root and accounted for
path by path, including when the worker dies halfway.

## Decision

1. **Three separate decisions.** An owner or admin opts an installation in as a _dedicated host_
   (`folder_write_installations`, versioned); the operator must also start that worker with
   `PRIVATE_POOL_FOLDER_WRITE=dedicated` and mark the root `"write": true` in
   `PRIVATE_POOL_FOLDER_ROOTS`. Shared hosts and read-only workers never lease a batch. On top,
   a project gets `stage` and `publish` separately (`project_folder_write_grants`, versioned,
   revocable), and only while it has an active read grant (ADR-0219). Auditors and members never
   decide write access; auditors never stage or publish.
2. **Stage first, on the machine.** A writer proposes up to 50 operations (`move`, `merge` of up to
   20 sources by concatenation — merge keeps its sources —, `delete`) by relative path; the database
   rejects absolute, `..`, `.`, empty-component, backslash and control-character paths. The root's
   own installation leases the stage attempt and records, per operation, source digests, the
   destination's revision (`absent` or a digest), the output digest and size, and a check:
   `ready`, `overwrite`, `delete`, `collision` (same or case-only-different destination, a
   destination that is another operation's source), `source_missing`, `refused` (link, folder,
   outside the root) or `unsupported` (over 64 MiB). Output bytes stay in the worker's journal.
   Staging never changes the folder.
3. **One manifest digest.** Both the worker and SQL (`file_batch_manifest_digest`) compute
   sha256 over the canonical text `aicos file batch manifest v1\n{batch}\n{handle}\n{generation}\n`
   plus per operation `op {id} {kind} {check}`, `src {digest|-} {path}` per source,
   `dst {before|-} {dest}` and `out {digest|-} {size|-}`. A stage answer whose digest does not
   match its facts is refused.
4. **Publish exactly what was reviewed.** `POST /v1/file-batches/{id}/publish` needs `If-Match`
   (batch version), an `Idempotency-Key`, the reviewed `manifestDigest`, the selected operation
   ids and, for every overwrite and delete, the exact file name typed
   (`file_batch_confirmation_required`). Blocked checks are refused
   (`file_batch_operation_blocked`); a changed manifest is `file_batch_manifest_changed`; the root
   must still be the staged generation on the same installation (`folder_grant_changed`). The
   selection is bound by `selection_digest` (sha256 of `aicos file batch selection v1`, batch,
   manifest and the sorted `{op} {confirmation|-}` lines), which the worker recomputes before it
   changes anything. It is a digest binding, not a key signature.
5. **Revision-checked, contained application.** The worker resolves every path component by
   component with `openat(O_NOFOLLOW)` from the root, creates missing parents with `mkdirat`, and
   applies each operation only if every source still has its staged digest and the destination its
   staged revision; otherwise the receipt is `changed_source` / `changed_destination` and nothing
   is forced. A new destination is linked with no-replace semantics; an overwrite renames over the
   staged revision. Before each change the journal records intent; after it, `applied`; then one
   receipt per path is reported. A receipt the platform does not acknowledge stops the attempt.
6. **Recovery and reconciliation.** A lost lease is re-leased (60-second leases, at most 3);
   the journal prevents re-applying a change. An attempt that reached the machine and was then
   lost leaves the outcome unknown: the batch becomes `reconciliation_required`. Reconcile (publish
   grant required) compares every path of the last publication with the journal and the disk and
   never writes: a result changed afterwards is `needs_inspection`. Batch states: `staging`,
   `staged`, `stage_failed`, `publishing`, `reconciling`, `published`, `partial`,
   `reconciliation_required`, `discarded`; `file_batch_settle` is the only place that decides them.
7. **Nothing private leaves the machine.** Host paths and file bytes are never sent to the
   platform, stored or logged; the platform holds relative names, digests, sizes and receipts.
8. **Gate.** Write-back runs only when the API has `FOLDER_WRITE_BACK=enabled` (default on only in
   development and test). Production write-back stays **not yet qualified**: develop and test
   against an enrolled, controlled worktree only.

## Consequences

- Every tenant table (`folder_write_installations`, `project_folder_write_grants`,
  `file_batches`, `file_batch_operations`, `file_batch_attempts`, `file_batch_receipts`) has
  ENABLE+FORCE RLS with `current_tenant_id()` and `is_active_member()`, composite tenant FKs,
  guard triggers (versions grow by one, requests and finished attempts are immutable, no deletes)
  and transport-only result columns written by `auth.file_batch_lease` / `auth.file_batch_report`
  under the `file-batch-transport` definer.
- Crash recovery is tested in Rust with an injected crash between a change and its journal record;
  the binary has no test hooks.
- Not yet: rename-in-place of directories, copy, a structured batch editor (the web form takes one
  operation per line), employees proposing batches from runs, and production qualification.
