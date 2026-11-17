# Milestone 5 report: Cross-team reuse

**Date:** 2026-11-17.
**Status:** Exit gate met (engineering). Design approval of the new screens is pending.

## Exit gate (PRD §20)

| Gate item                                                                                      | Proof                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A breaking change flags its known consumer and states unknown coverage                         | `reuse.api.test.ts`. A response property is removed and the change is classified `breaking`. The Analytics consumer is named and a migration task is created in its project. The proposal always carries the "only registered consumers are known" note.                                      |
| The breaking change is blocked until a different person approves exactly the reviewed contract | Publishing without a proposal returns 409. A pending proposal returns 409. The proposer cannot approve, even as owner. A tampered contract returns 409 ("differs"). The exact contract with the approved proposal returns 201, and the proposal is marked `published`.                        |
| A capability request closes only after consumer verification                                   | `reuse.api.test.ts` and `m6-acceptance.api.test.ts`. The lifecycle runs submitted → triage → accepted (a provider task is created in the owning project, with a task dependency) → in progress → review → published, then consumer verification: failed, then passed, then `verified_closed`. |
| Team B cannot write to Team A's code                                                           | A task in the consumer project that targets the provider's repository returns 403, and the error points to capability requests. The requester cannot take provider decisions (CAP-010), even as admin.                                                                                        |
| Cross-application access is granted, scoped and short-lived                                    | An operation-, environment- and expiry-scoped grant is approved by someone other than the requester. The deployed app exchanges its own credential for a 5-minute ES256 token, verified against the served JWKS. Revoking the grant or the credential takes effect at the next exchange.      |

## Delivered

- **Migration `0007_reuse`:**
  - Tables: `access_grants`, `service_credentials`, `change_proposals`, `capability_requests`, `capability_request_links`, `capability_decisions`, `task_dependencies`.
  - Database-guarded state machines.
  - CHECKs that prevent self-approval.
  - `auth.service_grants` definer.
- **`application-catalog/diff.ts`:** conservative OpenAPI compatibility rules, `aicos-openapi-diff@1`. Composed schemas are reported as `unknown`.
- **API:** 20 routes. The release gate is wired into version publication.
- **Web:**
  - Cross-team requests list and form.
  - Capability request record with steps, delivery, verification and escalation.
  - Change proposals on the interface page.
  - Access grants and service credentials on the application page.

## Tests (clean-clone results in `M6-report.md`)

- `reuse.api.test.ts`: 15 cases, including cross-tenant 404s and all the negative cases from the M6 security review.
- `diff.test.ts`: 10 cases.
- Migration constraint tests for 0007.
- Browser journey `m6-reuse.spec.ts`, which also covers M5.

## Known limits

- **Credential issuance is not idempotency-keyed.** Storing a replayable response would mean storing the one-time secret. A retry issues a second credential, which is visible and can be revoked. The other create routes honour `Idempotency-Key` (added after the M6 review, tested in `reuse.api.test.ts`).
- **No project-level membership model.** "Consumer side" is defined as the requester or anyone who did not act for the provider.
- **The diff rules are structural.** Semantic changes, such as different meaning for the same field, are not detected. The UI never presents "compatible" as "safe".
