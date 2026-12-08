# ADR-0239: Reviewed diagnostic disclosure

- **Status:** Accepted (Cowork 27: support reports with a redacted preview and confirmed delivery;
  the `support-intake-v1` adapter is **not yet qualified** and runs only against a loopback
  stand-in)
- **Date:** 2026-12-08
- **Owner:** database (0229), api (`feedback`), contracts (`feedback.ts`), web (company › Report a
  problem, the shell's account menu and the in-organization error view)
- **Builds on:** ADR-0213 (Panes), ADR-0232 (honest delivery states, loopback-only adapters),
  secret references (`vault:` / `env:`), `Idempotency-Key` handling
- **Source:** docs/design/cowork/BATCH5.md §27, DECISIONS.md (“Routines, delivery and feedback”,
  Batch 5 reservations 0229 / 0239)

## Context

People need to tell support that something broke, with enough context to act on it. A report
leaves the organization, so what is sent and where must be visible to the person before it goes.
Error context collected by an application easily carries credentials, cookies, raw logs, prompts,
local paths or other tenants' identifiers. A support intake can refuse a report, time out after
accepting it, or answer success without having accepted anything.

## Decision

1. **A report is the reporting person's own.** `feedback_reports`, its screenshot and its delivery
   attempts are visible only to the person who wrote it (RLS on `user_id`, tenant and active
   membership). Owners, admins and members report; auditors do not. The tenant's service
   principal may only record an attempt's outcome after the request returns.
2. **Redaction happens on the server, on every save, before anyone reviews.** Diagnostics are an
   allowlist of five keys with strict formats: `error_code`, `http_status` (4xx/5xx), `build_id`,
   `occurred_at` (RFC 3339 UTC within the last 30 days) and `route` (a route pattern with no
   identifiers). A value that looks like a credential (known key prefixes, JWTs, long random runs),
   carries a UUID, a private path, or fails its format is removed; only its key and reason are
   stored, never the value. The description keeps the person's words with credential-like tokens,
   `key=value` secrets and home-directory paths replaced, and the count is reported. The person can
   remove any remaining diagnostic. Nothing else (cookies, logs, prompts, unrelated records) is
   ever collected.
3. **Review binds what and where.** `POST …/preview` returns the exact payload (the screenshot as
   type, size and SHA-256; its bytes from `GET …/screenshot`), its byte length and SHA-256 digest,
   and the company's destination (label, host, revision). It records the digest against the report
   revision and destination revision. Any edit or screenshot change is a new revision with the
   review cleared (enforced by trigger); any destination change is a new destination revision.
4. **Only explicit confirmation sends, once.** `POST …/submit` requires an `Idempotency-Key`, the
   reviewed report revision, payload digest and destination revision. The server recomputes the
   payload and refuses (`feedback_review_stale`) if anything differs. It claims an attempt
   (`sending`, with the exact bytes) and commits before any byte leaves; at most one open or
   delivered attempt exists per report. The same key replays; a second key is refused while one
   is open or after delivery.
5. **Delivered means authenticated acceptance.** The intake must answer with
   `{acceptanceId, idempotencyKey, payloadDigest, signature}`, where `signature` is HMAC-SHA256
   under the destination's acceptance key over `support-intake-v1\n<id>\n<key>\n<digest>`. A bare
   2xx, a wrong signature, another key or digest is `unknown` (`acceptance_unconfirmed`). 4xx
   (except 408) is `rejected`; no connection is `not_sent`; a timeout, broken reply or 5xx is
   `unknown`. Rejected and not-sent reports are drafts again, content intact.
6. **Reconcile by the same key.** `POST …/reconcile` asks the intake (`GET {intake}/reports/<key>`)
   about an `unknown` attempt, or a `sending` attempt claimed by a process that is gone (another
   boot id, or older than 60 s). A signed acceptance delivers it; a 404 resends the same bytes under
   the same key (at most 20 sends); anything else stays unknown. The destination must still be at
   the attempt's revision; otherwise the attempt stays unknown for the intake's operator.
7. **Missing or unqualified destinations keep the draft.** One destination per company, configured
   by owners and admins with `vault:`/`env:` references for the bearer token and acceptance key.
   With none, preview shows `support_destination_missing` and submit refuses it. The adapter
   reaches only plain loopback stand-ins, and only where loopback integration targets are allowed;
   any other URL is stored, shown as unavailable, and never contacted
   (`support_destination_unavailable`).
8. **Retention.** Replaced, removed and discarded screenshot bytes are deleted in the same
   transaction (well within 24 h). Delivery deletes the report's description, contact, diagnostics,
   screenshot and the attempt's payload; the remaining row and attempt are a content-free receipt
   (module, digest, destination revision, delivery key, acceptance ID, timestamps). Purging
   receipts follows the operator's adopted terms and is not automated here.

## Consequences

- A person can see and remove exactly what support would receive, and a report is never sent to a
  destination other than the one displayed at review.
- A support claim needs a real operator-owned intake that implements `support-intake-v1`
  (acceptance signing, lookup by key). Until one passes qualification (dated record naming the
  intake, version, evidence owner, receipt and invalidation condition), production deployments
  keep reports as drafts with the reason shown.
- Redaction is pattern-based. It removes common credential shapes and every identifier-bearing
  diagnostic, but cannot recognize every secret a person types into the description; the preview
  is the control that makes the person the final reviewer.
- Contextual source links to the record that failed (slice 03) are limited to identifier-free route
  patterns until a link format that names no foreign identifier is agreed.
