# ADR-0070: Pinned-version impact carries through change proposals and publication

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** LIF-006 (change impact), LIF-011 (change simulation), NFR-002 (tenant
  isolation), NFR-012 (human approval of breaking changes)
- **Amends:** ADR-0066 §4 ("proposals and the gate are unchanged"), ADR-0026 (release gate)

## Context

ADR-0066 made pull request impact checks and change simulations compare a candidate with the
latest published version and with every version an active consumer pins. Change proposals and
the publication gate (SAD §13.3) still compared only with the latest. A protected pull request
could be flagged for breaking an older production consumer while the same contract was published
through the catalog without review. The simulation web form also flattened the per-version
results into a latest-only sentence.

## Decision

1. **One comparison.** Simulations, proposals and the publication gate share one bounded
   comparison (`ImpactService.compareVersions`, ADR-0066 §1–3, a fresh 40-comparison / 24 MiB
   budget per call, at most 4 pinned versions per interface). Versions past the bound are
   `unknown` with reason `comparison_limit`, never `compatible`.
2. **Gate on the worst.** Publication needs a proposal when the worst outcome across those
   versions is `breaking` or `unknown`, including a comparison-limit unknown. The simulation's
   `requiresApprovedProposal` says the same. `compatibility` stays "versus the latest".
   A first publication, or a change that is compatible or potentially breaking against every
   version that matters, is not gated (unchanged).
3. **Proposal evidence (migration 0056).** `change_proposals.version_results` (one
   `ImpactVersionResult` per version, checked by the 0052 shape function) and
   `evidence_digest`: sha256 over the candidate digest, rules version, baseline id and digest,
   every compared version (id, digest, latest, outcome, reason) and every consumer pin (edge,
   version, environment, consumer). The two columns are NULL together on earlier proposals
   (`change_proposals_evidence_pair`) and are insert-only (app_runtime's column UPDATE grant
   does not include them), so an approval approves exactly the recorded evidence. The API
   returns `versionComparisons`, `worstAcrossVersions` and `evidenceDigest` (null before 0056).
   Migration tasks are created for every known consumer when the worst outcome is not
   compatible; each task lists the findings for the version its consumer pins.
4. **Independent approval.** Unchanged rule: the approver is not the proposer (API check and
   table CHECK); the gate re-checks it.
5. **Atomic revalidation.** `publishVersion` first calls `lockForPublication`: a transaction
   advisory lock per interface (concurrent publications serialise), `FOR UPDATE` on the
   interface's versions (a new or re-pointed dependency edge must take `FOR KEY SHARE` on its
   version through the foreign key, so it waits), and `FOR SHARE` on its active edges
   (retirement waits). Inside that transaction the gate recomputes the comparison and the
   evidence digest and locks the proposal row. A mismatch is `409 publication_evidence_stale`
   with `staleReasons`: `baseline_changed` (another version was published),
   `versions_changed`, `consumers_changed`, `rules_changed`, else `outcomes_changed`.
6. **Old approvals.** An approved proposal without per-version evidence cannot authorise a
   gated publication: `publication_evidence_stale` (`versions_not_checked`); a new proposal and
   a fresh review are needed. Such proposals still record an ungated publication of exactly
   their content.
7. **UI.** The simulation form shows the per-version rows (version, digest, outcome with
   findings or the comparison-limit reason, consumers by environment) under its summary, using
   the ADR-0066 version table. Each proposal shows the same rows, or says it predates them.

## Consequences

- A change that breaks only an older pin, or that could not be compared within the bound, now
  needs review before publication, matching what a protected merge already required.
- Any pin, consumer or version change after approval sends the change back for review. That
  is deliberate: the approver judged a specific set of consumers.
- Every approved proposal recorded before 0056 needs a fresh proposal for a gated publication.
- Publication of one interface briefly blocks dependency registration on its versions.
