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

## Addendum (Cowork 10b/10c): the shared reviewed operation and per-path receipt

- **Status:** Accepted for 10b (migration 0230); 10c follows in ADR-0235 (migration 0231)
- **Date:** 2026-12-08
- **Source:** docs/design/cowork/BATCH5.md §10b, §10c and its worktree agreement ("freeze the
  private-worker reviewed operation and per-path receipt for 10b/10c first")

Both slices confirm a _reviewed operation_ on one installation and account for it path by path.
The format is fixed in `crates/worker-execution/src/reviewed_ops.rs` and mirrored in
`packages/contracts/src/reviewed-operations.ts`:

1. **Reviewed digest.** `sha256` of `aicos reviewed operation v1\n{kind}\n{installation}\n{handle}\n{generation}\n{key}\n`,
   then an optional `survivor {handle} {generation} {digest} {size} {path}` line, then
   `path {reference} {before} {after} {path}` per path, sorted by reference. A state is `absent`,
   a `sha256:` file digest or a mode-qualified Git blob (`100644 sha1:<hex>`).
2. **Per-path receipt.** `{reference, outcome, status, observed, reason}` where `outcome` is
   `confirmed`, `refused` or `reconciliation` and `status` keeps the slice's own word. Every
   ADR-0226 receipt status maps to exactly one outcome (`applied` → confirmed;
   `untouched`/`changed_source`/`changed_destination`/`refused` → refused; `needs_inspection` →
   reconciliation).
3. **Survivor guard (10b).** `{handle, generation, path, digest, sizeBytes}`. Before each removal
   the worker reopens the survivor without following links, requires a regular file at the
   reviewed generation, size and digest, and refuses a target that is the same file (same device
   and inode: a hard link) or the survivor itself.
4. **No silent downgrade.** A guarded publication binds its selection with
   `aicos file batch selection v2` (guard line included). A worker that predates the guard
   recomputes v1, finds a mismatch and changes nothing.
5. **Installation journal key.** `<state>/<area>/<key>/<manifest hex>`: a changed review never
   reuses an older journal.

**Open prerequisite.** Every instruction reaches a private worker through a SQL-built lease
(`auth.file_batch_lease`, `auth.folder_read_lease`), and the API's machine path cannot read tenant
rows (RLS needs an active member). Carrying a survivor guard to the worker, or any Git job, needs
either a replaced lease function or a new leased table, i.e. a migration. 10b and 10c were briefed
as "no migration"; that decision is returned to the integrator before either slice's dispatch,
API routes or UI is built.

### Resolution for 10b: migration 0230 (`0230_file_batch_survivor_guard.up.sql`)

The open prerequisite was resolved with a migration (DECISIONS.md "Batch 5b — schema
follow-ups"):

- **Verified hashing on the installation.** Listings carry no digests, so `file_duplicate_scans`
  (one part per installation, leased by `auth.file_duplicate_scan_lease`, answered through
  `auth.file_duplicate_scan_report`, renewable, 1 MiB result cap) and the immutable
  `file_duplicate_scan_roots` bind each part to the roots, generations and grant versions it was
  asked for. The worker hashes regular files without following links within 5,000 entries, 1 GiB,
  64 MiB per file and 30 seconds and reports coverage; the platform groups by `(size, sha256)`
  across installations. A scan is read-only and open to any active member who can read the
  project (auditors included). Its transport reuses the `file-batch-transport` definer.
- **Immutable guard bound to the batch.** `file_batch_survivor_guards` (one per batch) records
  the survivor's root, generation, read-grant version, path, digest and size, the reviewed digest
  and the request key. Only the batch author can insert it while the batch is staging, on the
  same installation, with the survivor's read grant current. The staged manifest digest is bound
  once, by trigger, when the transport records it; nothing may update or delete a guard.
- **Capability.** Installations report `dedup-guard-v1` (admitted by the capability CHECK and
  `auth.folder_capabilities_report`). `public.file_batch_attempt_current` refuses a guarded batch
  unless it holds deletes only, its installation still reports the capability, the survivor's
  grant and root are current, and (publish/reconcile) the guard's manifest equals the attempt's.
  The API refuses a direct publish with `file_duplicate_guard_unavailable` on the same terms.
- **Every guarded lease carries the guard.** `auth.file_batch_lease` emits `survivorGuard` on
  every lease of a guarded batch, retries included, and the selection digest is v2. Ordinary
  batches keep v1 and carry no guard (`FileBatchLease.input.survivorGuard` is optional).
- **Two keys.** Staging a cleanup requires the exact base name of each removal; publishing the
  batch requires it again, from the batch page, with per-path receipts.
- **Cross-installation groups** are shown for inspection only: a guard cannot be checked on
  another machine.
