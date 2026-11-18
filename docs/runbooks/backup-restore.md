# Backup and restore (NFR-009)

## Procedures

- Backup: `scripts/backup.sh [file]` → custom-format `pg_dump` taken as the cluster superuser
  (FORCE RLS hides rows from the owner role; a backup must never be silently partial).
- Restore drill: `scripts/restore-test.sh` restores into a disposable database and verifies row
  counts for every application table, the migration ledger, RLS enable/force flags and the full
  policy list, then drops the disposable database. It prints the elapsed seconds of each phase
  (backup, restore, verify, total). It runs in `pnpm verify`. `AICOS_DB=<name>` drills another
  database of the local cluster.
- Everything the platform stores is in PostgreSQL: tenant data, audit and outbox, artifacts
  (screenshots, test logs, exports are `bytea` rows), and the platform loop heartbeats
  (`auth.component_heartbeats`). Keycloak keeps its own database (back it up with the same
  method; users and sessions are not in the platform dump). There is no separate object store.
- Secrets (`.env`, tenant credential variables) are not in any backup; they are restored from the
  secret manager of the deployment.

## Measured restore time

`scripts/restore-test.sh`, 2026-11-17, Apple M4 Max (14 CPU), PostgreSQL 17 in Docker Desktop
(8 GB VM), local SSD:

| Database                                                   | Size   | Dump   | Backup | Restore   | Verify | Total  |
| ---------------------------------------------------------- | ------ | ------ | ------ | --------- | ------ | ------ |
| `aicos` (development data, migrations 0001–0027)           | 18 MB  | 1.2 MB | 0.3 s  | **0.7 s** | 0.2 s  | 1.2 s  |
| `aicos` + 4 M synthetic rows (`AICOS_DB=aicos_rto_probe`)¹ | 831 MB | 183 MB | 10.1 s | **5.6 s** | 0.6 s  | 16.3 s |

¹ A scratch copy of `aicos` (`CREATE DATABASE … TEMPLATE aicos`) with one extra table of 4 M rows
(RLS enabled and forced, so the drill's checks apply), dropped after the drill. It measures
restore throughput at a realistic size: about **150 MB of database per second** of
`pg_restore` on this hardware, single job. Larger databases restore with `pg_restore --jobs=N`.

## RPO and RTO per deployment tier

RPO = data that may be lost; RTO = time until the control plane serves requests again. Targets
assume the procedures above have been drilled in that environment; record each drill's numbers
here.

| Tier                                                                                        | Backup method                                                                                              | RPO                                                                                            | RTO                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local** (developer laptop, `infrastructure/compose/dev.yml`)                              | `scripts/backup.sh` on demand (before migrations or demos)                                                 | Since the last manual backup (no guarantee)                                                    | Minutes: restore measured at 0.7 s for the development data; `pnpm infra:up` + `pnpm db:migrate` + restore                                                                         |
| **Single node** (one VM: PostgreSQL, API, worker, web)                                      | Nightly `pg_dump` (custom format) to off-host storage + continuous WAL archiving (`archive_command`, PITR) | **≤ 5 min** (WAL archive interval, `archive_timeout=300`)                                      | **≤ 1 h** (target): provision host/VM (≈ 20 min, scripted), restore base backup + replay WAL (≈ 1 min per 10 GB at the measured rate, plus WAL replay), start services, smoke      |
| **HA** (managed or Patroni PostgreSQL with a synchronous standby; ≥ 2 API/worker instances) | Synchronous streaming replica + continuous WAL archive + daily base backup; cross-region copy of backups   | **0** for a node or zone failure (synchronous commit); ≤ 5 min for a region loss (WAL archive) | **≤ 5 min** for node/zone failover (automatic promotion; stateless API/worker reconnect); **≤ 1 h** for region loss (restore in the second region as single node, then rebuild HA) |

Notes:

- The API and worker are stateless; their RTO is process start (seconds) once the database is
  back. Temporal keeps its own persistence: in-flight agent runs resume from Temporal history
  after a Temporal restore, and runs whose history was lost are failed by their timeout
  (`workflowExecutionTimeout`), never silently re-run.
- Outbox events not yet published at the time of a failure are delivered after the restore (the
  relay resumes from `published_at IS NULL`); subscribers must tolerate redelivery (events carry a
  stable `id`).
- A restore to an older point loses audit events after that point; the incident record must
  state the RPO actually incurred.
- Single-node and HA numbers are targets built from the measured restore throughput above; no
  production environment exists yet to drill them. The first drill in each environment replaces
  the estimate with a measurement in this table.

## Drill log

| Date       | Environment | Database          | Result | Restore | Total  |
| ---------- | ----------- | ----------------- | ------ | ------- | ------ |
| 2026-11-17 | local       | `aicos` (18 MB)   | PASS   | 0.7 s   | 1.2 s  |
| 2026-11-17 | local       | 831 MB scratch DB | PASS   | 5.6 s   | 16.3 s |
