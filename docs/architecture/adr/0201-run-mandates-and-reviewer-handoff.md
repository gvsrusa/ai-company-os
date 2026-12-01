# ADR-0201: Founder-approved mandates and a platform-started reviewer handoff

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0197 (run review), ADR-0198 (effect fence)
- **Source:** tasks/todo.md 3a, 3b; parts of R1, R6

## Context

The first agent team is an implementer plus one read-only reviewer under terms a founder approves
once. Runs are short and bounded (≤ 2 h), so a parent cannot sit in a workflow waiting for days;
the wait has to live outside the run.

## Decision

1. **Mandate.** `run_mandates` (migration 0184) records the sponsor, task, implementing agent, the
   one eligible reviewer, permitted operations (`implement`, optional `request_review`), total
   budget, the reviewer's reserved share and expiry (≤ 31 days). Terms are immutable; a change is
   a new mandate. `POST /v1/tasks/{taskId}/mandates/preview` returns the normalized terms and the
   plain-language lines the sponsor approves; `POST …/mandates` (Idempotency-Key) approves them;
   `GET /v1/mandates/{id}` shows terms, runs and handoffs; `POST /v1/mandates/{id}/revoke`
   (If-Match, reason; sponsor or owner/admin).
2. **Implementing run.** `RunStart.mandateId` starts the single implementing run of a mandate; the
   start rechecks task, agent, status and expiry and caps `maxCostMicros` at budget − share.
3. **Handoff.** `auth.claim_mandate_handoffs` creates exactly one `run_handoffs` row per finished
   mandated parent with a recorded pull request (UNIQUE parent, stable request id) and leases it.
   The API job (or `aicos-api settle-mandate-handoffs`) starts the review child under the tenant's
   service principal on behalf of the sponsor: bound to the mandate's reviewer, `mandate_id` set,
   `maxCostMicros` = the reserved share, read-only per ADR-0197. It refuses (and records why) when
   the mandate is revoked or expired, the sponsor can no longer start runs, the company is paused
   or the reviewer cannot run.
4. **Durable wait.** The wait is the handoff record and the task staying in review, not a sleeping
   workflow; findings come back through ADR-0197 and remain tied to the reviewed head.
5. **Revocation and expiry** stop every further effect of the mandate's runs through
   `mandate_fence()` in `run_effect_fence()` (`run_effect_refused: mandate_inactive`).

## Not yet

Agent-initiated delegation (the implementing agent asking for help mid-run), several reviewers or
graders (4a), mandate UI on the task page, parked parent workflows that resume (R3).
