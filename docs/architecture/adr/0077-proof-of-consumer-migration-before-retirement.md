# ADR-0077: Proof that a consumer migrated before its old dependency retires

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Amends:** ADR-0039 (capability portfolio: consumer migrations and retirement)
- **Builds on:** ADR-0066 (pinned versions)
- **Requirements:** CAP-015, LIF-008, NFR-002

## Context

A consumer migration (ADR-0039) closed as `migrated` once its migration task was accepted.
That retired the consumer's edge on the deprecated version and counted towards retirement.
Accepted work shows that someone reviewed a change. It does not show which version the
consumer now uses in the environment of the edge being retired, or that the consumer's tests
pass against that version there. A consumer could also stop using an interface altogether.
That case had no outcome of its own, so it was recorded as "migrated" with nothing to migrate
to.

## Decision

1. **Progress and completion are separate.** `POST /v1/consumer-migrations/:id/status` now
   records only `in_progress`. A migration closes only through
   `POST /v1/consumer-migrations/:id/complete` (`If-Match`: the migration version,
   `catalog.write`). The completion is validated, and the old edge retired, in one
   transaction.
2. **Migrated.** The body restates `consumerApplicationId` and `environment`. The server
   checks both against the migration and its edge (400 on mismatch). Neither is taken as
   authority. The body also names `replacementVersionId` and carries consumer-test evidence
   (`environment`, `result`, `origin`, http(s) `artifactUri`, optional `contentSha256`,
   `summary`). The completion is refused when any of these holds:
   - the evidence was taken in another environment (400, `evidence.environment`);
   - the migration task is not accepted (409);
   - the replacement is not another version of the same interface (400);
   - the replacement is obsolete, meaning deprecated or retired (409);
   - the consumer has no active, non-inferred edge (a *pin*) on the replacement in that
     environment (409; the consumer records that dependency first);
   - the tests did not pass (409).
3. **Removed.** A consumer that stopped using the interface closes as `removed`. It needs:
   - the task accepted or cancelled;
   - cited evidence (http(s) `artifactUri`, for example the pull request that removed the
     client, or a runtime observation) taken in that environment;
   - no other active, non-inferred pin of that consumer on the interface in that environment.

   If another pin remains, the API answers 409 and the consumer completes as migrated
   instead. `removed` is a distinct `consumer_migrations.status`. Like `migrated`, it is final
   and no longer counts as unmigrated for retirement.
4. **What is recorded.** Each completion writes:
   - an immutable `evidence_records` row about the retired edge (`subject_type
     dependency_edge`; `consumer_test` for migrated, `verification` for removed). Its summary
     carries the outcome, environment, consumer, version and replacement, and the
     platform's keys override any of the same name in the submitted summary;
   - an immutable `consumer_migration_completions` row (migration 0063) binding the
     migration, consumer, environment, retired edge, replacement version and pin, evidence,
     reason and actor;
   - the migration status, with `migrated_at` as the retirement time;
   - the edge's `retired_at`;
   - the audit event `consumer_migration.migrated|removed` (`ConsumerMigrationCompleted`).

   `VersionDeprecation.migrations[].completion` returns the binding.
5. **Enforced in the database too.** Migration 0063 checks the following on insert of a
   completion:
   - the completion names an open migration exactly;
   - its environment is the retired edge's environment;
   - the evidence is about the retired edge and has the outcome's type;
   - for `migrated`: the replacement is an active sibling and the pin is a live, non-inferred
     edge of that consumer, version and environment;
   - for `removed`: no other such pin remains.

   The consumer-migration guard allows `pending|in_progress → removed` and accepts
   `migrated` or `removed` only when a completion of the same outcome exists. Completions
   have ENABLE+FORCE RLS (current tenant and active member). `app_runtime` may only SELECT
   and INSERT them.
6. **Concurrency.** A completion takes these locks, in this order:
   - the deprecated version `FOR SHARE`;
   - the replacement version and the pin `FOR SHARE`;
   - the migration `FOR UPDATE`.

   Retirement locks the version `FOR UPDATE`, so it waits for an in-flight completion and then
   counts it, or it commits first, and the completion then sees a retired version (409). A
   replacement cannot be deprecated while a completion onto it is in flight. Two completions of
   one migration serialize on the row lock. The second sees the new version (412) or the closed
   status (409). The whole transaction rolls back on any refusal, so no evidence row is left
   behind.
7. **The exception path is unchanged.** `contract.retire_exception` still binds the exact
   list of unmigrated consumers. Its execution still marks the open migrations `exception`,
   and retirement still accepts an executed approval of that digest. A completion recorded
   after an exception was approved changes the list, so retirement needs a new exception or
   none.

## Consequences

- A retired dependency now records which replacement the consumer pins in that environment.
  It also links to the consumer-test run that showed the move works, or to the evidence that
  the consumer stopped using the interface.
- Consumer teams record the replacement dependency before completing. The form says so, and
  the 409 names the missing pin.
- The evidence environment is what the submitter states, backed by the cited artifact. The
  platform does not run the consumer's tests itself.
- `removed` checks pins when the completion is recorded. A pin added afterwards is a new
  dependency and follows the usual rules (a deprecated version opens a new migration).
- The web form for progress offers only "Mark in progress". "Complete migration" and "No
  longer used" are separate forms. A completed migration shows the version it moved to, or
  that it no longer uses the interface, with a link to the cited evidence.
