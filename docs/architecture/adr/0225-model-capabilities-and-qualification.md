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
