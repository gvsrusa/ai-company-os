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

## Addendum (Cowork 09b, 2026-12-08): file intake and multi-root navigation

Migration `0211_folder_intake`. Extends this decision and ADR-0226; nothing above changes.

1. **Capabilities.** An installation reports what it supports (`PUT …/folder-capabilities`,
   recorded in `folder_installation_capabilities`): `intake-v1` (pins sent files) and
   `batch-ops-v2` (stages `import` and `copy`). Unknown strings are ignored. Nothing is sent to,
   saved on or copied by an installation that has not reported the capability
   (`folder_worker_unsupported`); older workers keep working unchanged.
2. **Declared intake.** A writer of a project declares up to 20 files (16 MiB each, 64 MiB
   together, names ≤ 8 levels, no case-insensitive duplicates) for one granted root: name,
   observed type, size and SHA-256. A preview reports per file `ok`, `collision`, `too_large` or
   `invalid_name` first. The intake is bound to the root's grant version, generation and
   installation; any change makes it not current. Idempotency keys bind the exact declaration.
3. **Bytes only through the private path.** Bytes exist only when this deployment has an approved
   private path (`FOLDER_PREVIEW_DELIVERY=api-relay`; otherwise `folder_intake_unavailable`). The
   API checks them against the declaration (`folder_intake_digest_mismatch`), holds them in its
   bounded in-memory relay (128 MiB, 5 minutes; `folder_intake_capacity`) and the installation
   fetches them under its own 60-second lease (3 attempts; the shared pool token and other
   installations are refused). The installation verifies them again and pins them in its own state
   (`<state>/folder-intake/<handle>/<item>/<hex>`), never in the root. The database keeps names,
   sizes, digests and outcomes only. Item states: `pending`, `pinned`, `changed`, `refused`,
   `expired`, `unknown`; `staged`/`published` are derived from the save batch.
4. **Download to the asker only.** A pinned file is sent back by the installation, verified
   against the pin, and served from the relay to the member who asked, for 5 minutes
   (`folder_intake_download_expired` after; `folder_intake_bytes_gone` if the relay dropped it).
5. **Save and copy are reviewed batches.** Save to project folder stages the pinned files as
   `import` operations of a separate ADR-0226 batch on the same root, gated on a stage grant,
   `batch-ops-v2` and write-back; publication follows ADR-0226 unchanged. `copy` copies one file
   within a root or from another root of the _same_ installation (with a current read grant on the
   source; `folder_transfer_boundary` otherwise) and never removes its source. The canonical
   manifest adds `intake <item>` / `from <handle> <generation>` lines for these kinds only, so v1
   digests are unchanged; an attempt stops reaching the machine when a source grant or generation
   changes or an import's item is no longer pinned.
6. **Multi-root explorer.** One view lists every root granted to a project with its state
   (`active`, `replaced`, `installation_revoked`, `revoked`), installation and capabilities, and
   searches names across the latest listing of each directory (last 30 days). Its cursor is bound
   to the digest of the visible roots; any grant, generation or installation change makes it
   `folder_cursor_stale`.

New problem codes: `folder_intake_unavailable`, `folder_worker_unsupported`,
`folder_intake_capacity`, `folder_intake_expired`, `folder_intake_item_state`,
`folder_intake_item_busy`, `folder_intake_download_expired`, `folder_intake_saved`,
`folder_intake_destination_changed`, `folder_transfer_boundary`, `folder_cursor_stale`,
`folder_intake_digest_mismatch`, `folder_intake_bytes_gone`. Pins on the installation are not
pruned yet (same as snapshots above).
