# ADR-0225: Model capabilities and qualification by named model and operation

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 08 "Qualify model routes by named model and capability"
  (`docs/design/cowork/BATCH3.md` §08, `docs/design/cowork/DECISIONS.md` §2–3), decided under the
  founder's delegation. Amends ADR-0088 (addendum of the same date) and feeds ADR-0222.

## Context

A route (`provider:model` or `openai-compatible:alias:model`) could be configured, allowed by
policy and verified for metadata (07a), yet nothing recorded whether the named model behind it
actually answers a given operation. Two models behind one base URL looked alike; a private route
could not prove it never reached a cloud; the picker (05b) left reasoning levels as
`capabilityUnknown`. Founders need configured, reachable, qualified and eligible kept as four
separate facts, with each qualification tied to the exact configuration it observed.

## Decision

1. **Family registry in `aicos-models` (`capability.rs`).** Families with an adapter in this
   build: `ollama` (`ollama-chat@1`, private local) and `openai-compatible`
   (`openai-compatible-chat@1`, configured endpoint). Gateway, other private local, native cloud
   and multimodal families are listed as tracked, with no adapter, and are never shown as
   qualified. Operations: `chat`, `toolCall`, `imageInput`; only `chat` and `toolCall` are sent
   in this build. Probe bodies use the same request serializer and response decoder as runs, a
   fixed check prompt (no company content) and an output bound of 64 tokens.
2. **Declarations** (`model_capability_declarations`, migration 0206): per route, immutable
   revisions of input modalities (text required; image, audio), reasoning levels (`null` unknown,
   `[]` none, or a subset of the 05b `low|medium|high`) and a declared context limit.
   `POST /v1/companies/{companyId}/model-capabilities` (`policy.manage`, `expectedRevision`, 412
   when stale). A declaration proves nothing and shows as declared, never observed.
3. **Observations** (`model_qualification_observations`, immutable): one row per attempt,
   recording route, operation, reasoning, location, the checked configuration (declaration
   revision, endpoint id and version, adapter protocol and version, credential reference and
   revision, policy version), destination origin, outcome (`qualified|failed|unreachable|
authRequired|unsupported|policyDenied|unavailable` with a stable code), requests sent (0 or 1),
   whether storage was requested, HTTP status, latency, configured price, reserved maximum and
   settlement (`none|free|settled|ambiguous`), usage, and an evidence reference. CHECKs make a
   refusal record zero requests and nothing reserved, and a `qualified` outcome carry one request.
4. **Qualify.** `POST /v1/companies/{companyId}/model-qualifications` (`policy.manage`,
   `Idempotency-Key`) carries the revisions the person reviewed and the maximum charge shown;
   any mismatch is `412` and nothing is sent. Refusals (not allowed, no adapter, missing
   endpoint, undeclared reasoning or modality, unpriced modality, loopback disabled, destination
   outside the worker's rules, over the 1,000,000 µ$ cap, retention without the recorded consent,
   unavailable credential) are recorded with zero requests. Otherwise exactly one bounded request
   goes from the platform API to that route only, never a fallback, with a 20 s deadline, and the
   charge is settled from reported usage or recorded ambiguous.
5. **Currency and eligibility.** An observation counts only while every checked key still
   matches (stale reason shown otherwise); policy changes affect eligibility, not
   qualification. Eligible = qualified, current and allowed by the current policy.
   `GET /v1/companies/{companyId}/model-capabilities` (`run.read`) returns per route the four
   facts, per-operation quote, latest platform observation and a short history.
6. **Worker-pool location.** Qualification from a worker pool is not available in this build; a
   request for it is recorded as `unavailable` with zero requests, and paid routes refuse it.
7. **05b wiring.** `assistant_settings::defaults::resolved` reads
   `model_capabilities::reasoning_levels`: a declared route offers only levels with a current
   qualified observation; undeclared routes stay `capabilityUnknown`.
8. **Retention consent** is enforced on the row (ADR-0088 addendum, same migration); a
   qualification of a storing endpoint is refused unless the marker equals its base URL.
9. **Web.** The models page route pane shows the facts, adapter, declaration, each operation's
   state word and icon, the last check (location, destination, outcome, reserved vs settled
   charge, evidence), a qualify dialog naming destination, location, maximum charge and retention
   before sending, a declaration sheet and earlier checks.

## Consequences

- No named external model is qualified by this change; evidence comes from controlled local
  responders. Real provider qualification is an attended owner action.
- Paid qualification has its own reserved/settled record, capped at $1 per request, outside the
  run spend ledger; an abandoned paid call is recorded ambiguous. No in-flight cancellation.
- Concurrent requests with the same idempotency key send at most one request (addendum below).
- Reasoning and image input cannot be qualified until an adapter sends them.

## Tests

`crates/models` and `crates/api` unit tests (probe bodies, evaluation, URL rules, drift,
settlement); `packages/contracts/src/model-capabilities.test.ts`; web
`agents/models/qualification.test.ts`; `tests/migrations/cowork-model-capabilities.test.ts`;
`tests/integration/cowork-model-capabilities.api.test.ts`;
`tests/security/cowork-model-capabilities.api.test.ts`; e2e
`tests/e2e/cowork-model-capabilities.spec.ts` (written, not run).

## Addendum (2026-12-07): one provider send per idempotency key

The shared `PostKey::replay` lock is transaction-scoped, and qualification commits before the send
so a slow destination does not hold the tenant transaction. Two same-key requests could therefore
both pass `replay`, both send (a paid call could be charged twice) and the second then failed with
500 on the duplicate `idempotency_keys` row.

`PostKey::hold` (`crates/api/src/idempotency.rs`) now takes a second advisory lock,
`idem-effect:{user}:{key}`, in its own short transaction on a separate pooled connection, before
`replay`, and keeps it until the result is stored and committed. A same-key request waits for it,
then `replay` returns the stored response (identical 201 body) or `idempotency_key_reuse` (422) for
a different body; it never sends. A wait beyond `lock_timeout` 9 s (below the pool's 10 s
`statement_timeout`; one send is bounded at 20 s) answers 409 `conflict` "still in progress",
following the `approvals/revoke.rs` precedent. The lock ends with its transaction, so an error or
panic path releases it on rollback. Requests without a key are unchanged. No schema change.
Tested in `tests/integration/cowork-model-capabilities.api.test.ts` (concurrent same body;
concurrent different body) against a responder that delays its answer.

## Addendum (2026-12-07): provider key groups, discovery and bounded rotation (Cowork 08b)

Source: `docs/design/cowork/BATCH4.md` §08b, decided under the founder's delegation. Migration
`0210_model_key_groups.up.sql`.

1. **Key groups hold references only.** One optional ordered group per configured endpoint
   (`model_key_groups`, versioned; members per revision immutable in `model_key_group_members`).
   A member is a company vault reference (`vault:NAME`) that must exist in the same company; an
   environment reference or a value is refused. `PUT /v1/companies/{companyId}/model-key-groups/
{endpointId}` (`policy.manage`, `expectedRevision`, 412 when stale) adds, removes, reorders,
   enables or disables. An endpoint without a group keeps its single `credential_ref` path
   unchanged (run calls and 08 qualification).
2. **Batches.** `POST …/model-key-groups/{endpointId}/batches` (`policy.manage`, Idempotency-Key
   required) runs one reviewed `discover`, `testOne`, `testAll` or `rotate` against the group,
   endpoint and policy revisions shown (412 otherwise) and the approved total charge (a chat
   probe's maximum per billable reference; a rotation bills at most one; ≤ 1,000,000 µ$). Refusals
   before sending are problems with nothing recorded or sent: no group, destination outside the
   worker's rules, loopback disabled, model not allowed by policy, storage without current
   retention consent, every reference disabled or in backoff, another batch of the group in
   flight (409). Destination, named model, storage and location never change within a batch.
3. **Claim before transmission.** The batch row (with the caller's key and a request hash) and
   then each attempt row (`claimed`, with its reserved maximum, the secret's version and the
   endpoint version) are committed before any byte is sent; the attempt is finished exactly once
   afterwards (guard triggers). A lost sender leaves the attempt `claimed` (shown in flight, then
   awaiting reconciliation) and the batch unfinished; the same key returns that state (200) and
   sends nothing. A different body with the key is 422.
4. **Classification and rotation** (`aicos_models::key_group`). 401/403 invalid credential, 404 not
   entitled, 429 rate limited (backoff from `Retry-After`, 1 s–1 h, default 60 s; the reference is
   skipped until then), no connection unreachable (nothing sent): these advance a rotation. 5xx,
   deadline, transport failure after sending or an oversized answer are ambiguous: the rotation
   stops, the reservation stays, charge awaits reconciliation. Other 4xx or an answer that does not
   prove the check fail and stop. `testAll` runs at most two probes at once; a member removed (any
   group revision change) before its claim is recorded `skipped` with zero requests. A revoked or
   missing secret is `refused` with zero requests.
5. **Discovery** lists `GET {base}/models` with one reference (never billable); IDs are filtered to a
   conservative character set, de-duplicated, at most 500. 404/405/501 or a non-listing is
   `unsupported`, distinct from an empty list. Discovered, declared, qualified and eligible stay
   separate facts; a passing key check or a listing qualifies nothing (0206 observations remain the
   only qualification evidence). Overrides go through 08's declaration writer and 07a's endpoint
   writer.
6. **Reads.** `GET …/model-key-groups` (`run.read`) per endpoint: destination, storage terms, group,
   members with reference state/revision, selection eligibility and latest health (stale when the
   endpoint or the secret's version changed), latest discovery, named models with the four facts
   and per-probe maximum, quote and recent batches; plus `…/model-key-batches/{id}` and
   `…/model-key-attempts/{id}`.
7. **Selection hook.** `model_keys::ordered_references` returns the references a call through an
   endpoint tries now (`None` without a group). Wiring it into the worker's run-call path is the
   integrator's hook; until then runs keep the single-reference path.

   **Integration status (2026-12-08): not wired; run calls keep the single-reference path.** The
   hook lives in `crates/api` and reads its tables as `app_runtime`, but run and planning model
   calls are made by the worker (`crates/workflows` `model_target` and the planners, and the
   TypeScript worker) as `aicos_worker`, which 0210 deliberately grants nothing on
   `model_key_groups`, `model_key_group_members` or `model_key_attempts`. Wiring it honestly needs
   (a) a migration granting the worker a scoped read of the group, its members and the latest
   per-reference backoff, and (b) a per-reference attempt record for run calls, written before
   transmission inside the spend ledger's claim (`authorized_chat`), so that a 401/403/404/429
   releases only that attempt's reservation and advances while a 5xx or timeout keeps it and
   stops. Both change the worker's least-privilege grants and the billing path; no migration
   number is reserved for the integrator in Batch 4 (0209–0219 are slice-owned), and no real
   provider's rotation is qualified. This is a follow-up slice with its own migration and an
   amendment of this addendum; an endpoint with a key group is used by run calls through its
   single `credential_ref` until then.

   **Amendment (2026-12-08, Cowork 08b follow-up, migration `0232_model_key_run_attempts`):
   wired for hosted run and planning calls in both workers.** This supersedes the status above.
   - _Worker reads._ `aicos_worker` may SELECT `model_key_groups` (id, scope, revision) and
     `model_key_group_members` only where the group's endpoint is readable to the worker, i.e. one
     its current run or planning run names in a recorded route (the 0015/0046 `model_endpoints`
     worker policies), and the selection columns of `model_key_attempts` (reference, disposition,
     backoff, time) for those groups. It has no write grant on any 0210 table and cannot see
     another endpoint's group. `auth.model_key_backoffs(group)` (SECURITY INVOKER, caller's RLS)
     returns each reference's backoff from its latest attempt, batch or run, so a 429 seen by a
     run also takes the key out of batch selection and the key-group page, and vice versa. A
     planning run, which 0054 lets read only the secret its endpoint's `credential_ref` names, may
     also read the secrets the current members of that endpoint's group name, while its draft is
     generating (an agent run already reads its company's secrets, 0031).
   - _Transport._ `ModelFailure` (Rust) and `ModelError` (TypeScript) carry the provider's HTTP
     status and a 429's `Retry-After`; the native model transport (`aicos_models::http`, the Node
     addon) now returns that header so both workers compute the same backoff.
   - _Run attempts._ `model_key_run_attempts` records each reference a run's call tries: run id
     (`app.run_id`), group revision, endpoint version, route, the call's ledger key, sequence,
     position, reference, the secret's version and `spend_key`, the reference's own
     `model_spend_reservations.attempt_key` (composite FK). Inside the existing claim
     (`authorized_chat` in `crates/workflows` `spend.rs`; `authorizedChat` in `apps/worker`
     `spend.ts`), the reference's reservation `<call key>:r<n>` (same request body, same bound) and
     its `claimed` row are written in one transaction and committed before transmission; a
     reservation dated in a UTC month that has already ended is rolled back and authorized again.
     The row is finished once (guard trigger): 401/403 `invalidCredential`, 404 `notEntitled`, 429
     `rateLimited` (backoff from `Retry-After`, 1 s–1 h, default 60 s) release only that
     reservation and the call tries the next reference; a 5xx, deadline, transport failure after
     sending or an unmetered priced answer is `ambiguous`, keeps its hold and stops the rotation
     (the existing route fallback and Temporal retry then apply unchanged); another 4xx (`failed`)
     or a connection that never opened (`unreachable`) releases and stops (same destination: the
     next key cannot fare better). A reference that cannot be resolved (missing, revoked, no
     keyring) is recorded `refused` with no reservation and the call advances. At most one hold
     of a call exists at a time, so rotation never exceeds the call's original bound; a replayed
     attempt finds its ledger key `existing` and sends nothing. Disabled or backed-off members are
     not tried; when none is left the call is not sent (transient when only backoff excludes them).
   - _Unchanged._ An endpoint without a group keeps its single `credential_ref` (no attempt rows,
     unsuffixed ledger key). Private worker pools keep the single-credential path: pool jobs
     resolve only `env:` references on the pool's host, and a group holds only company `vault:`
     references, which pools refuse (ADR-0047); the pool path therefore cannot use groups.
   - _Tests._ `crates/workflows` `key_rotation` unit tests;
     `tests/integration/cowork-model-key-run-rotation.api.test.ts` (two keys with one refused,
     429 backoff across runs, 503 stop with the hold kept, revoked/disabled references, no-group
     path, a planning call, no second claim or finish of one reservation; run with
     `AICOS_TEST_NATIVE_WORKFLOWS=true` for the Rust worker) and
     `tests/security/cowork-model-key-run-rotation.api.test.ts` (worker least privilege). The
     evidence is a local stand-in; no real provider's rotation is qualified.

RLS: ENABLE + FORCE on all four tables, tenant + active member for reads, owner/admin as
themselves for inserts, the claimer for finishing an attempt; composite tenant/company FKs; the
worker role has no grant in 0210 (0232 adds the scoped reads described in item 7's amendment). No secret value is stored in any row, event, receipt or log.

Not yet qualified: no real provider's discovery or key rotation has been exercised; evidence comes
from a controlled local responder. Private Ollama has no endpoint row and therefore no key group.

Tests: `crates/models` `key_group` and `crates/api` `model_keys` unit tests;
`packages/contracts/src/model-key-groups.test.ts`; web `agents/models/key-groups.test.ts`;
`tests/integration/cowork-model-key-groups.api.test.ts`;
`tests/security/cowork-model-key-groups.api.test.ts`; e2e
`tests/e2e/cowork-model-key-groups.spec.ts` (written, not run).
