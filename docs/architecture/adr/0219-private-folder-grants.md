# ADR-0219: Private folder grants, bounded previews and task pins

- **Status:** Accepted
- **Date:** 2026-12-07
- **Owner:** database (0200), api (`folder_grants`), worker-execution (`folder_roots`), private
  worker (`folder_reads`), contracts, web (Worker pools › Folders, task › Private folder sources)
- **Builds on:** ADR-0195 (installation identity), ADR-0035/0046 (pool transport)
- **Source:** docs/design/cowork/BATCH2.md §09, DECISIONS.md §2–3

## Context

Cowork slice 09 lets a project use files that live only on a company's own machine: an owner
grants a folder to a project, a writer previews one file and pins the exact revision to a task.
The platform must never learn the host path, never store file bytes, and never let one
installation, project or tenant answer for another.

## Decision

1. **Roots by handle.** An enrolled installation registers each root from its local
   `PRIVATE_POOL_FOLDER_ROOTS` JSON file with `PUT /v1/worker-pools/installations/{id}/folder-roots/{handle}`
   (`{generation, label}` only). `auth.folder_root_register` resolves the credential with
   `worker_pool_principal`; the shared pool token is refused (`installation_required`, 403), another
   installation's path is `installation_mismatch`. A handle is unique per tenant among active roots;
   a lower generation is `folder_root_stale_generation`. When the holding installation is revoked,
   a new installation may register the handle; the old root is `replaced` and its grants die.
2. **Grants.** `project_folder_grants` (read only, versioned; `If-Match: "0"` before the first) are
   changed by `policy.manage` (owner, admin) and listed for every member. Revoke keeps the row.
3. **Reads, not pool jobs.** `folder_reads` is its own queue: pool jobs need a run/plan owner,
   persist results and would be leased by older workers that cannot answer. Reads reuse the pool
   credential, rate limits, 60-second lease, renew and holder-only answers, but are leased only by
   the root's own installation (`auth.folder_read_lease`). Reads are visible to their asker only
   (RLS), expire after 5 minutes, and are cancelled (`revoked`) when the grant version, root
   generation or installation changes. A manifest lists ≤100 direct children (name, kind, size);
   names are validated in `auth.folder_read_report` to lie directly inside the directory read.
4. **Previews need an approved private path.** `FOLDER_PREVIEW_DELIVERY=api-relay` declares the API
   process that path (default in development/test only). Preview text then passes through API
   memory for the asker for 5 minutes and is never written to the database, logs or activity.
   Otherwise preview and pinned reads are refused before any job is created
   (`preview_unavailable`). The relay is per API process: multi-instance deployments need sticky
   routing — **not yet qualified for production**.
5. **Pins.** `POST /v1/tasks/{id}/folder-pins` (task.write, Idempotency-Key required) attaches the
   caller's own completed preview: read, entry and digest must match, and the grant version, root
   generation and installation must still be current. A trigger re-checks every match. Pins are
   immutable; activity records the digest, never the file name. The installation keeps the
   reviewed bytes as an owner-only snapshot (`<state>/folder-snapshots/<handle>/<hex>`), so a pin
   can be previewed again (`kind: pinned`); a pruned snapshot answers `expired`.
6. **Containment on the worker.** Paths are resolved component by component with
   `openat(O_NOFOLLOW)` from the root's descriptor; links, special files and `..` are refused,
   files over 16 MiB or non-UTF-8/binary are `unsupported`, and a file that changes during capture
   is `changed`.

## Consequences

- Unpinned manifests and reads are purged 30 days after last use; pins keep name, size and digest
  for the task's life. Local snapshot pruning on the worker is not implemented yet.
- Members and auditors see roots only through an active grant; the company inventory is for
  owners and admins.
- New problem codes: `folder_root_handle_taken`, `folder_root_stale_generation`,
  `folder_root_inactive`, `folder_manifest_stale`, `folder_grant_revoked`, `folder_grant_changed`,
  `folder_read_not_ready`, `folder_pin_mismatch`, `folder_pin_exists`, `preview_unavailable`,
  `installation_required`.
