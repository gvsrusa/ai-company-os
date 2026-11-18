# ADR-0047: Encrypted tenant secret store with `vault:` references

- **Status:** Accepted
- **Date:** 2026-11-18
- **Owner:** platform
- **Requirements:** PRD INT-001, SEC-001, SEC-003; builds on ADR-0028 (tenant-namespaced
  references), ADR-0023 (run-bound worker), ADR-0025 (flag-gated definer functions), ADR-0036
  (service principal); constrained by ADR-0046 (private pools)

## Context

Records store a secret _reference_, never a value (SEC-003). Until now the only provider was
`env:NAME`, a variable of the resolving process, namespaced per tenant (ADR-0028). An operator
had to provision every tenant credential into the API's and worker's environments, and a tenant
could not set or rotate its own credentials. INT-001 asks for credentials a tenant manages
itself, encrypted at rest.

## Decision

1. **A `vault:NAME` reference** names a secret of the _same company_ as the record that holds it
   (connection credential and webhook secret, model endpoint key, signal source secret, event
   subscription signing secret). `env:` references keep working unchanged. Names match
   `^[A-Z][A-Z0-9_]{2,63}$` and are unique per company; values are 1 byte to 16 KB of UTF-8.
2. **Storage: `tenant_secrets` (migration 0031)** holds ciphertext only, under ENABLE+FORCE RLS
   (`auth.current_tenant_id()` AND `auth.is_active_member()`), with the composite company FK.
   Rows are never deleted.
3. **Envelope encryption, `node:crypto` only.** Each value is encrypted with its own random
   256-bit data key (AES-256-GCM, random 96-bit IV, 128-bit tag); the data key is wrapped with a
   platform master key (AES-256-GCM). Both encryptions authenticate additional data binding the
   ciphertext to `tenant | company | name | version` (and the wrapped key also to the master-key
   version), so a ciphertext copied to another row, company, tenant, name or version does not
   decrypt. Any authentication failure fails closed with a value-free error. Stored layout:
   `iv || tag || ciphertext`.
4. **Master keys: `SECRET_STORE_MASTER_KEY_REF`**, a platform-level reference read at startup by
   the API and the platform worker: `env:NAME` (version 1) or a versioned list
   `1=env:OLD,2=env:NEW` whose highest version is current. Each variable holds 32 random bytes in
   base64. **Unset means the store is off**: setting a value answers `503 not_ready`, storing a
   `vault:` reference answers `503 not_ready`, and resolving one fails with "the secret store is
   not configured". There is no plaintext fallback. Configuration errors name the variable, never
   a value. The DEV-ONLY key published in `.env.example` is refused unless `NODE_ENV` is
   `development` or `test` (an unset `NODE_ENV` counts as production).
5. **Write-only API** (`integration.manage`: owner and admin; members get 403; another tenant or
   company 404):
   - `PUT /v1/companies/:companyId/secrets/:name {value}` creates (no `If-Match`, 201) or
     replaces (`If-Match` with the current version, 200; 428 without, 412 stale). Setting a
     revoked name again replaces its tombstone. No `Idempotency-Key` is used: a PUT is idempotent
     by its precondition, and the idempotency store would otherwise keep a digest of the value.
     This is a deliberate exception to the "Idempotency-Key on creates" rule: a client that
     retries a create whose first response was lost gets 428 (the name now exists). It must then
     list the secrets, and if the name shows version 1 created at about its own request time,
     treat the create as done; replacing the value needs `If-Match` with that version. The
     platform cannot tell a retry from a second writer without comparing the value, which it
     refuses to keep in any form outside the ciphertext.
   - `GET /v1/companies/:companyId/secrets` lists name, reference, status, version, created,
     updated, last used and revoked times. No response carries a value or ciphertext.
   - `DELETE /v1/companies/:companyId/secrets/:name` (`If-Match`) revokes: the ciphertext is
     destroyed, the row stays as a tombstone, and every reference then fails with
     "secret NAME was revoked".
   - Each change writes audit and outbox events naming company, name and version only.
6. **Versions** advance by exactly one with a new value or a revocation; the application seals the
   value under the version it will have, and a trigger rejects any other step. Recording a use
   (`last_used_at`, throttled to once a minute) and re-wrapping never change the version. The use
   is recorded in its own short transaction with the caller's RLS context and
   `FOR UPDATE SKIP LOCKED`, never in the caller's transaction: that transaction usually goes on
   to an outbound call, and a row lock held across it would block other uses and revocation.
   `touchTenantSecret` (`packages/database/src/tenant-secrets.ts`) is the one sanctioned place
   that sets RLS settings outside `withTenantTx`/`withUserTx`/`withRunTx`: it copies
   `app.user_id`, `app.tenant_id` and `app.run_id` from the caller's transaction (UUID-checked,
   transaction-local, never from request input) into its own transaction. If a context helper
   later adds a setting the policy needs, the copy must add it too; until then the write matches
   no row and only the use time is lost (it fails closed).
7. **Resolution just in time, through the caller's RLS context.** `resolveTenantSecret(ref,
tenantId, {companyId, vault})` in `packages/integrations` reads the ciphertext through a
   `VaultAccess` bound to one transaction, checks tenant, company and name, and decrypts in the
   process that needs the value:
   - the API as the requesting member (connection, repository, release, tracker and security-alert
     calls; approved executions), or as the tenant's service principal for unauthenticated
     webhooks (GitHub, signal sources);
   - the outbox relay as the tenant's service principal (event signing);
   - the platform worker inside its run transaction: the `aicos_worker` policy shows only secrets
     of the run's company, and the worker may only update `last_used_at`.
     References are validated when stored: `vault:` needs the store on and an active secret of that
     name in the record's company (`validation_failed` otherwise).
8. **Private pools never receive `vault:` material.** A private pool resolves credentials from its
   own environment (ADR-0046); the platform worker fails a pool run whose model endpoint or
   repository credential is a `vault:` reference with a clear `SecretUnavailable`, and the pool
   contract accepts only `env:` references.
9. **Master-key rotation is an operator CLI only: `pnpm secrets:rotate`**
   (`apps/api/src/secrets/rotate-cli.ts`). It connects with `DATABASE_OWNER_URL` as `aicos_owner`,
   the trust level of migrations, and never runs through the API or its management port
   (corrected in review: a first version exposed it on the management port with definers
   executable by `app_runtime`, which gave every tenant's API process a cross-tenant read of
   wrapped keys and an irreversible overwrite; migration 0032 revokes that).
   - Procedure: add the next key version (`1=env:OLD,2=env:NEW`; versions advance by one) to the
     API's and the worker's environment and restart them, so new values are wrapped with the new
     key; run the CLI with the same setting; re-run it until it reports `remaining 0`; only then
     remove the old key from the configuration.
   - Every active secret wrapped with the previous key is unwrapped and re-wrapped with the
     current one; value ciphertext is never read or changed. Owner-only definer functions
     (`secret-store-rotate`) do the cross-tenant work: one lists ids, versions and wrapped data
     keys only; one stores a re-wrapped key only for the same secret version still wrapped with
     `p_from` and only to `p_from + 1`; one counts the secrets still below the current version.
   - The run is idempotent; a secret replaced meanwhile is skipped; a key it cannot open is
     reported as failed (exit code 2) and left unchanged.

## Alternatives considered

- **An external KMS or vault product:** stronger key custody, but a new runtime dependency and
  network hop on every resolution; the `VaultAccess` seam allows one later.
- **One master-key encryption per value (no data keys):** rotation would re-encrypt every value
  and need the value ciphertext in the rotation path.
- **PostgreSQL `pgcrypto`:** keys would travel to the database in SQL parameters and statement
  logs.

## Trade-offs and costs

- The API and platform worker hold the master keys in memory; a compromise of either process
  exposes the store, as it already exposed `env:` credentials.
- Rotation needs the owner connection and both keys in one operator shell; it is not audited per
  tenant (it changes no tenant-visible state) and prints only counts and secret ids.
- `last_used_at` is best effort and approximate: written in its own short transaction after the
  value was read, throttled to once a minute and skipped while the row is locked. A failed write
  never fails the use; it is logged (`secret last-used time not recorded`, with the company id
  and the database error code only, never the secret's name or value).

## Verification

- `packages/integrations/src/vault.test.ts`: keyring parsing without echoing keys; round trip;
  tampering, row, company, tenant, name and version swaps and wrong keys fail closed; rotation;
  the published dev key refused outside development and test.
- `tests/migrations/tenant-secrets.test.ts`: RLS for members, suspended members and other
  tenants; run-bound worker decrypts only its run company's secrets and can only record use;
  version, delete and re-wrap guards; definers owner-only (42501 for `app_runtime`), their
  outputs and one-step bound; `vault:` reference constraints.
- `tests/integration/secrets.api.test.ts`: write-only API with 403/404/412/428; `vault:` accepted
  only for active secrets of the same company; just-in-time use by connection verify, signal
  webhook, outbox relay and a real worker run; tampering; revocation; a revocation and a second
  use not blocked by an in-flight use; rotation by the CLI (refusals, idempotent re-run,
  `remaining 0`) and not on the API or management port; store off; and a scan proving no value appears in any response, problem, log line, event
  delivery or stored column of any table.
