# ADR-0220: Installation-scoped CLI inventory

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 11 "Discover CLI inventory on an enrolled installation"
  (`docs/design/cowork/BATCH2.md`, `docs/design/cowork/DECISIONS.md` §2–3), decided under the
  founder's delegation.
- **Related:** ADR-0045 (third-party CLI harness execution stays blocked), ADR-0195 (installation
  identity), ADR-0204 (runtime inventory of private hosts)

## Context

Founders want to see which coding-agent CLIs (Claude Code, Codex, Gemini CLI, Hermes, OpenClaw)
exist on the machines running their private workers, before any of them can be run (slice 12).
The private worker already reports the runtime components it executes sandboxed jobs on with its
heartbeat (ADR-0204), but nothing reported CLI agents. Running arbitrary commands on a customer's
host, or trusting what a worker says about itself, would both be unsafe; and a detected binary is
not evidence that a harness for it works (ADR-0045).

## Decision

1. **Fixed probe catalog, metadata only.** The worker (`crates/private-worker/src/cli_inventory.rs`)
   knows five catalog entries. Claude Code (`claude --version`, `X.Y.Z (Claude Code)`), Codex
   (`codex --version`, `codex-cli X.Y.Z`) and Gemini CLI (`gemini --version`, `X.Y.Z`) have enabled
   probes. Hermes and OpenClaw have none, because no metadata-only invocation is established for
   them, so they always report `unsupportedProbe` and nothing is run. Each probe resolves one fixed
   name on the worker's `PATH`. It runs that file with a fixed argument vector, a cleared environment
   (only `PATH`, a fresh empty `HOME` removed afterwards, `NO_COLOR`, `TERM=dumb`), no stdin, a
   5-second timeout and 4 KiB of stdout. It accepts only one printable-ASCII line in the product's
   exact format. It keeps a bounded status (`detected`, `missing`, `timedOut`, `unsupportedProbe`,
   `failed` with `nonZeroExit`/`unrecognizedOutput`/`outputTooLarge`/`notExecutable`/`spawnFailed`),
   the parsed version and the SHA-256 of the executable's contents. Raw output, paths, environment
   and credentials are discarded. The worker cannot drop operating-system privileges it does not
   have; the probe runs as the worker's own user.
2. **Reported at the heartbeat's scheduling point, by an installation only.** After a successful
   heartbeat, an installation starts a report in the background when one is due
   (`PRIVATE_POOL_CLI_INVENTORY_SECONDS`, default 600; `PRIVATE_POOL_CLI_INVENTORY=false` turns it
   off). The report goes to `POST /v1/worker-pools/installations/{id}/cli-inventory` with the
   installation's own short-lived credential. A worker using the shared pool token never reports.
   The report carries `reportId`, a strictly increasing `sequence` (milliseconds since the epoch,
   or one more than the previous report), the worker's `observedAt`, the requested
   `expiresInSeconds` (60–3600; three intervals by default) and one observation per catalog entry.
3. **Storage and authority** (migration 0201). `installation_cli_reports` holds one immutable row
   per report: tenant, company, pool and installation (composite FKs to the pool and to
   `(tenant_id, pool_id, installation_id)`), report ID, sequence, the server's `received_at`, the
   bounded `expires_at` and the observations. Count, strings and serialized size are bounded by a
   CHECK shared with the writer. Only `auth.worker_installation_cli_report` writes, and only for
   the installation the bearer digest resolves to (`worker_pool_principal`). That rules out the
   shared token, a sibling's credential, an expired credential and a revoked installation or pool.
   Tenant, company and pool come from the credential. The principal's `FOR SHARE` lock makes a
   revocation wait for an in-flight report and refuse every later one. A replay of the same report
   is `duplicate`. Another report under a used ID is a 409 `cli_inventory_report_conflict`. A
   sequence at or below the latest is a 409 `cli_inventory_out_of_order`. An `observedAt` in the
   future or older than 10 minutes is a 400. The shared token or another installation's credential
   is a 409 `installation_mismatch`. The last 20 reports are kept, plus each probe's two latest
   detections. RLS is enabled and forced. `app_runtime` may SELECT only as an active owner or admin
   of the tenant; no login role may insert, update or delete, and PUBLIC cannot execute the
   function.
4. **The server derives everything that matters.** `GET /v1/worker-pools/{poolId}/installations/
{installationId}/cli-inventory` (`policy.manage`: owners and admins) returns every catalog entry.
   For each it gives a state derived on this read from the current pool and installation. The
   states are `revoked` (installation or pool), `neverProbed`, `offline` (no heartbeat for 120 s),
   `stale` (latest report expired), and otherwise the latest observation's status. Only a fresh,
   attributable observation of an active, online installation of an active pool is `detected`.
   The response also carries the latest observation, the last successful detection (kept across
   failed refreshes, expiry and revocation), whether the executable digest changed since the
   previous detection (`executableReplaced`), `compatibleRunner` (null: no qualified adapter),
   `certified` and `eligibleNow`. A report cannot assert any of the last three.
5. **Detection is not certification.** No certification record exists, so `certified` is false
   and `eligibleNow` (certified and detected now) is false for every backend. Detection creates no
   job, run or employee and changes no eligibility. Execution, ACP handshake, full-auto modes and
   OpenClaw gateway support stay gated by their own evidence and ADR-0045. A controlled test
   executable proves the parser and bounds only. A named product's version probe is qualified only
   by a dated record naming the operation, version and enrolled installation. No such record
   exists yet, so every tuple is **not yet qualified**.
6. **Web.** The Worker pools page shows a Detected agents region with one line per active
   installation. Each line links to `worker-pools/detected-agents/{poolId}/{installationId}`, which
   shows each backend's state, version, executable digest, certification, eligibility and last
   detection. Members and auditors are told the inventory is for owners and admins.

## Consequences

- Operators see which CLIs exist and when that was last true without granting the platform any
  way to run them. Slice 07c and 12 can consume the read contract (`InstallationCliInventory`).
- The executable digest makes a later certification bind to an exact binary. Drift shows as
  `executableReplaced` and can invalidate a certification in slice 12.
- Existing runtime-component inventory (ADR-0204) is unchanged and keeps its consumers.
- Workers that predate this endpoint never report; a worker that gets 404/405 stops trying for
  its lifetime.
