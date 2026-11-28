# ADR-0066: Impact checks compare the candidate with every version consumers pin

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** LIF-006 (change impact), LIF-011 (change simulation), NFR-002 (tenant
  isolation)
- **Amends:** ADR-0060 (pull request impact checks), ADR-0063 (contract evidence for merge)

## Context

Impact analysis found the consumers on every registered version of an interface but compared
the candidate only with the latest publication. A protected merge could look clean while a
production consumer still pinned to an older version relied on something the candidate
removes (the latest version had already removed it under an approved proposal, and the
candidate is compatible with the latest).

## Decision

1. **Versions that matter.** For an interface, the latest published version plus every
   distinct version that an active, non-inferred dependency edge pins
   (`versionsThatMatter`). Order: latest first, then versions with production consumers,
   staging, development, newest first. That is the order a bounded comparison spends its
   budget.
2. **One comparison per version.** The candidate is diffed once against each version under the
   interface's protocol rules. The latest comparison reuses the diff the simulation already
   makes. Each result records the version id, semantic version, contract digest, `latest`, the
   outcome, at most 20 significant findings with the total count, and the consumers pinned to
   exactly that version with their environment.
3. **Bounded work.** At most 4 pinned (non-latest) versions are compared per interface. A pull
   request check shares one budget across its interfaces: 40 comparisons and 24 MiB of
   contract bytes (version plus candidate per comparison). A version beyond either bound is
   recorded `unknown` with reason `comparison_limit`, never `compatible`. Such a check is
   `partial`.
4. **Outcome.** An interface's outcome is the worst across its versions (breaking > unknown >
   potentially breaking > compatible). The check's affected environments are those of
   consumers pinned to a version whose outcome is not compatible. A spec that could not be
   compared lists every version that matters as `unknown` with reason `not_compared`.
   `POST /v1/interfaces/:id/change-simulations` returns the same `versionComparisons` and
   `worstAcrossVersions`. Its `compatibility` stays "versus the latest" because that is what
   the publication gate (SAD §13.3) uses. Proposals and the gate are unchanged.
5. **Storage (migration 0052).** `pull_request_impact_checks.version_results jsonb`, one entry
   per (interface, version). The database checks the shape: an array of at most 5000 objects
   with typed keys, a compatibility enum, `reason` null or `comparison_limit|not_compared`
   (only with `unknown`), and at most 20 findings each. The function used by the CHECK is
   granted to `app_runtime` only. The API parses entries with the strict
   `ImpactVersionResult` schema on write and read. Rows stay immutable. The column is NULL for
   checks recorded before this migration.
6. **Staleness and binding.** The ADR-0063 snapshot (and therefore the merge binding digest)
   now also covers, per interface, each version that matters with its digest and the recorded
   outcome and reason. New stale reasons:
   - `versions_changed`: the set of pinned versions or their digests changed. A change of the
     latest alone is `baseline_changed`.
   - `versions_not_checked`: the check predates per-version results.

   A consumer that moves its pin after approval therefore makes the bound evidence stale
   (`consumers_changed`, `versions_changed`), so the decision or execution fails and a fresh
   check is needed. Approvals bound before this change no longer match their digest and fail
   as stale.

7. **UI.** The pull request "Consumer impact" panel shows one row per compared version under
   each interface: version, digest prefix, outcome with findings or reason, and the consumers
   pinned to it by environment. The approval page's contract evidence lists the bound check's
   per-version rows. On phones the consumers and findings fold under the version.

## Consequences

- More honest results: an older production pin can make an otherwise compatible change
  breaking or, past the budget, unknown, which needs an exception under a protected merge.
- Every existing check reads as stale (`versions_not_checked`) until it is run again.
- Coverage is still limited to registered consumers (the ADR-0060 coverage note applies).
