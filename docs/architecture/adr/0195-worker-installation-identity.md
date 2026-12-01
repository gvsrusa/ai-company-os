# ADR-0195: Private worker installation identity

- **Status:** Accepted
- **Date:** 2026-11-30
- **Owner:** api (pool transport), database, private worker, contracts, web (Worker pools)
- **Amends:** ADR-0035/ADR-0046 (pool token), ADR-0129 (lease function), ADR-0162 (lease history)
- **Requirements:** RUN-012 (private pools), NFR-002 (tenant isolation)
- **Source:** tasks/todo.md slice 1c, I1, I2, R5 (installation half)

## Context

Every installation of a private worker pool authenticated with the same static pool token. The
owner could not tell which machine held a lease, and revoking a lost or compromised machine meant
revoking the whole pool. A self-reported machine id would not help: anyone holding the token could
claim any id.

## Decision

1. **Bootstrap trust.** An installation presents the pool token once, at enrollment
   (`POST /v1/worker-pools/installations`), with the raw 32-byte Ed25519 public key it generated
   (`ring`, already in the lockfile). Migration 0178 records a `worker_installations` row
   (tenant, company, pool, key, status, version). A key enrolls once, ever: the key is unique
   across pools and states. Re-enrolling the same active key in the same pool returns the same
   installation (a worker that crashed before saving its id). A key of a revoked installation is
   `installation_key_retired` (409).
2. **Proof of possession.** `POST …/installations/{id}/challenge` returns a single-use 32-byte
   nonce (stored as its digest, 60 s). The installation signs
   `aicos-installation-credential/v1\n<installationId>\n<challenge>` and sends it to
   `POST …/installations/{id}/credentials`. The API reads the enrolled key for an open challenge,
   verifies the signature and calls `auth.worker_installation_issue`. That function consumes the
   challenge and records the credential in one statement. The credential is a bearer
   `aicos_inst_…` token, stored as its SHA-256 digest, valid for 15 minutes. Knowing an
   installation id is not enough to get one.
3. **Expiry and rotation.** Each installation rotates its own credential after two thirds of its
   lifetime, or 30 s before expiry for short lifetimes. Old and new credentials overlap until the
   old one expires, so a rotation in flight never fails a call. Siblings on the same version
   rotate independently. A refused call is retried once with a fresh credential. If that
   credential is also refused, the worker stops. It never re-enrolls by itself.
4. **One resolver.** Every pool definer function (heartbeat, lease, renew/result/fail, stopped)
   resolves the bearer digest through `public.worker_pool_principal`. The function returns the
   pool and the installation, or null for the shared token. The shared token resolves only while
   the pool is active and `shared_token_jobs` is on. A credential resolves only while it is
   unexpired and both the installation and the pool are active. The resolver takes `FOR SHARE` on
   the installation row.
5. **Binding.** A lease records `pool_jobs.installation_id`, and every attempt records
   `pool_job_attempts.installation_id` and `lease_principal` (`installation` or `shared_token`).
   Renewals, results, failures and stop reports from any other principal are refused with 409
   `installation_mismatch` and change nothing. This includes another installation, the shared
   token presenting an installation's lease, and an installation presenting a shared-token lease.
   Guards keep a lease's installation and an attempt's holder immutable.
6. **Revoking one installation.**
   `POST /v1/worker-pools/{poolId}/installations/{id}/revoke` requires owner or admin
   (`policy.manage`), If-Match on the installation `version` (412 if stale, 428 if missing), and
   records audit plus outbox `WorkerInstallationRevoked`. It locks the installation `FOR UPDATE`.
   In-flight leases (holding `FOR SHARE`) therefore finish first and appear in the response's
   `heldLeases` with their `leaseExpiresAt`. No lease is granted after the revocation. Held jobs
   are not reassigned; they run out and go to the next worker that leases them. Revocation is
   terminal.
7. **Migration path.** Existing pools keep `shared_token_jobs = true`, so legacy workers keep
   working. `PUT /v1/worker-pools/{poolId}/access` takes `{sharedTokenJobs, enrollmentOpen}`,
   owner or admin, with If-Match on `accessVersion`. Once off, the shared token only enrolls.
   Closing enrollment stops a machine that still holds the pool token from coming back with a new
   key. Leases from before 0178 have no recorded holder and are reported as `unavailable`. They
   are never assigned to an installation retroactively. Revoking the pool still ends everything
   at once.
8. **Worker.** `aicos-private-worker` enrolls by default (`PRIVATE_POOL_IDENTITY=installation`).
   It keeps its PKCS#8 key and installation id in a 0600 file inside its state directory (so two installations with their own state directories never share an identity)
   (`PRIVATE_POOL_INSTALLATION_FILE` overrides the path). It falls back to the shared token only
   when the control plane has no enrollment route (404/405) or when `PRIVATE_POOL_IDENTITY=shared`.
9. **Read model and UI.** `GET /v1/worker-pools/{poolId}/installations` (`run.read`) lists
   installations with key fingerprint, versions, last seen, credential expiry and held leases. It
   also returns the 20 most recent lease holders. Worker pools → Installations offers
   "Revoke this installation" and the two access switches.

## Consequences

- No new crate: `ring` (already used by the API) signs on the worker and verifies on the API.
- Credential and challenge digests are never readable by `app_runtime`. Members see only expiry.
- Every pool call costs one extra indexed lookup and a share lock on one installation row.
  Last-seen updates skip a row another call is updating (`SKIP LOCKED`), so parallel lease loops
  of one installation never deadlock.
- The agent-to-agent handoff half of R5 (sender/recipient-bound grants) is not part of this
  decision.
