# ADR-0235: Review and change the index of one granted Git worktree

- **Status:** Accepted (live mutation only on a dedicated installation with write-back; production
  write-back not yet qualified, as ADR-0226)
- **Date:** 2026-12-08
- **Owner:** database (0231), api (`git_changes`), worker-execution (`git_index`), private worker
  (`git_index`), contracts (`git-changes.ts`), web (folder explorer › Git changes)
- **Builds on:** ADR-0219 (folder grants and roots), ADR-0226 and its 10b/10c addendum (reviewed
  operation, per-path receipt, dedicated installation opt-in, publish grant), ADR-0195
  (installation identity)
- **Source:** docs/design/cowork/BATCH5.md §10c, DECISIONS.md "Batch 5b — schema follow-ups"
  (0231 `git_index_attempts`, ADR-0235)

## Context

A project with a granted folder that holds Git worktrees needs to see branch, staged and
unstaged changes and to stage, unstage or discard exactly what a person reviewed, without the
platform ever holding a host path or customer bytes beyond bounded diffs, and without any action
that commits, pushes or touches a sibling worktree. The ADR-0226 operation enum has no Git verbs
and its dispatcher must not learn them. Every instruction reaches a private worker through a
SQL-built lease, so a Git instruction needs its own leased table (BATCH5 first said "no
migration"; DECISIONS "Batch 5b" assigns 0231).

## Decision

1. **Capability.** Installations report `git-index-v1` when Git runs on the host (admitted by
   the capability CHECK and `auth.folder_capabilities_report`). Without it nothing is inspected
   or changed (`git_inspection_unsupported`); an attempt whose installation stops reporting it is
   cancelled before it is leased.
2. **One table, two kinds.** `git_index_attempts` holds an _inspection_ (read-only; any active
   member who may read the project; bound to installation, root generation and read grant) or a
   _mutation_ (owner/admin/member; bound in addition to the completed inspection it was reviewed
   from, the current `publish` write grant on the company's dedicated installation, the action,
   the reviewed instruction and its digest, and the Idempotency-Key). Requests are immutable,
   finished attempts final, rows never deleted. `git_index_receipts` holds one immutable receipt
   per reviewed path (ADR-0226 addendum shape). Both tables ENABLE+FORCE RLS with
   `auth.current_tenant_id()` and `auth.is_active_member()`; the runtime role can only insert
   attempts and read.
3. **Transport.** `auth.git_index_lease` / `auth.git_index_report` (installation credential
   only; the shared pool token is refused) reuse the `file-batch-transport` definer. A lease is
   60 s, renewable; an inspection answered after its grant changed is discarded.
4. **Discovery.** Worktrees are the root and directories up to two levels down (not hidden, not
   links) holding `.git`, whose top level, Git directory and common directory are all inside the
   root. Identities are opaque (`sha256("aicos git worktree v1\n{handle}\n{generation}\n{rel}")`
   truncated); paths are relative.
5. **Inspection.** `git status --porcelain=v2 --no-renames --untracked-files=all` (a rename is
   reviewed as a removal and an addition). Each entry carries HEAD, index (mode-qualified blob)
   and working (`sha256:`) states and exact bounded diffs (`line_diff`, 256 KiB per side, 1,000
   lines, 500 characters per line, no clipping or truncation). Binary, oversized, conflicted,
   submodule, link and unreadable entries carry a reason and cannot be changed here. The index
   checksum is the SHA-256 of the worktree's own index file.
6. **Reviewed change.** The digest is the ADR-0226 addendum reviewed operation with kind
   `git-index-{action}`, key `{worktreeId}:{head}:{indexChecksum}`, and per path
   `(before, after)`: stage = (index, working), unstage = (index, HEAD), discard = (working,
   index). "All" is the enumerated listed paths. Discarding an untracked file removes it and needs
   its exact name typed; nothing else needs a name. The API recomputes the digest at confirmation
   (`git_change_review_changed`) and the worker recomputes it before reading anything.
7. **Effect on the machine.** Only on roots the host serves writable. Git runs without global or
   system configuration, prompts, optional locks, hooks or fsmonitor, and stages exact bytes
   (`hash-object --no-filters`). The worker journals its intent
   (`<state>/git-index/<attempt>/<review hex>`) before taking the worktree's own `index.lock`
   exclusively, then rechecks HEAD, the index checksum and every working digest under the lock
   (any change: refused, nothing written). Stage/unstage rewrite a private copy of the index
   with `update-index --index-info` and replace the index through the held lock (all old or all
   new); discard restores the index blob beside the file and renames it into place, or unlinks
   the untracked file. A sibling worktree's index is never opened for writing.
8. **Interruption.** A repeated instruction (lost lease or restart) reads the journal first: a
   recorded result is reported again; an intent is reconciled under the lock (releasing a lock
   this attempt holds, identified by device and inode): the reviewed after-state is
   `confirmed`, the before-state `refused` (untouched), anything else `reconciliation`. Nothing
   is repeated. A mutation that can no longer be leased after it was handed out (expired, out of
   tries, grant or capability changed) or that the worker reports as failed ends as
   `reconciliation`, never as "nothing happened".

## Consequences

- Inspections may be requested by auditors; changes need a writer, the dedicated opt-in and the
  `publish` grant, and are refused on deployments where write-back is unavailable.
- Running `git status` elsewhere may rewrite the index's stat data, which changes the checksum
  and forces a fresh review. That is intended: any unseen index change forces review.
- Exec-bit-only changes are staged with the working file's mode but the working state carries
  bytes only.
- Repository-configured clean/smudge filters are not run when staging; the staged blob is the
  exact reviewed bytes.

## Alternatives considered

- **Reusing `file_batch_operations` with Git verbs:** rejected by the slice (no Git verbs in the
  0207/0211 enum; older workers would misread them).
- **Running `git add`/`git restore`:** rejected: they run filters and hooks, take their own lock
  after our recheck, and cannot be bound to the reviewed bytes.
- **Renames as one operation:** deferred; reviewing two independent paths keeps every receipt
  exact.
