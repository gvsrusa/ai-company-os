# ADR-0064: Post-release verification of a deployment

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** LIF-009 (release trace), OPS-004 (signals), OPS-005 (change records),
  NFR-002 (tenant isolation)

## Context

A succeeded deployment says the pipeline finished, not that the release did what it was meant to
do. Nothing connected an incident (or its remediation change record) to the exact deployment that
was supposed to fix it, and nobody could record "we looked after release and it works / it does
not". Treating "succeeded and nothing broke for an hour" as verified would be inference from timing.

## Decision

1. **Signals carry the environment they were observed in (migration 0050).**
   `signals.environment` is optional on `SignalCreate` (API and signed webhook), set at insert and
   never updated (no UPDATE grant). NULL means "not reported", not "any".
2. **Links (`deployment_verification_links`).** `POST /v1/deployments/:id/verification-links`
   `{signalId | changeRecordId, note?}` (signal.write) records one immutable row. The record must
   belong to the deployment's application (a change record through its signal; a change record
   with no signal has no established application), and a signal reported from an environment
   must match the deployment's. Otherwise 422 `verification_out_of_scope`; a trigger enforces the
   same rule in the database. Linking changes nothing about the signal or change record: incident
   closure keeps its own rule (a verified change record with evidence, ADR-0041).
3. **Checks (`deployment_verifications`, `deployment_verification_evidence`).**
   `POST /v1/deployments/:id/checks` `{checked, observedAt, outcome: verified|failed,
evidenceIds[], evidenceUrls[], correctsId?}` (signal.write). Only a deployment that went live
   (succeeded, or rolled back after succeeding) is checked (409 otherwise); the observation is not
   before it finished and not in the future (400). Cited evidence must be evidence of a change
   record linked to this deployment (422 otherwise, naming another application or environment
   when that is the reason; the database checks it too). Rows are never updated or deleted: a
   correction is a new row naming the row it corrects, each row corrected at most once.
4. **Status.** The uncorrected check with the latest observation (ties: the later record) decides
   `verified` or `failed`. With no such check the status is `unknown` with the reason — never
   inferred from elapsed time. The status is on the trace (`verification` section,
   `GET /v1/deployments/:id/verification`) and on each Portfolio release cell (`lastSuccess.value
.verification`).
5. **Nearby signals, context only.** The verification section lists unlinked signals of the same
   application, from the same environment or none reported, received from 24 h before the
   deployment started to 24 h after it finished (max 20). They are labelled as context and say
   nothing about cause.
6. All three tables have ENABLE+FORCE RLS (`auth.current_tenant_id()` and
   `auth.is_active_member()`), composite `(tenant_id, company_id, …)` FKs, insert-as-self
   policies, and the `immutable_row` trigger.

## Consequences

- A deployment can be shown as verified only by a person's recorded observation.
- A wrong link cannot be removed; it stays as history. The outcome is what checks say. (Amended
  by ADR-0068: a link can be withdrawn, append-only.)
- Signals reported without an environment can be linked to any environment's deployment of their
  application; the environment check applies only when the reporter said where.
