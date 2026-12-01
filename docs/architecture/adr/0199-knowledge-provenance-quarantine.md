# ADR-0199: Knowledge provenance edges, quarantine and read-only reflection proposals

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0031 (knowledge store), ADR-0160 (knowledge receipts), ADR-0092/0198 (run
  effect fence)
- **Source:** tasks/todo.md slices 4b and R9

## Context

Agents read company knowledge through `knowledge_search`, and every returned item version is
recorded as a knowledge receipt (ADR-0160). Accepted work is summarized back into knowledge
(ADR-0124). Nothing recorded which versions a derived summary was built from, and nothing could
stop information later found to be wrong or poisoned from being retrieved again, reused in a
derived summary, or acted on by a run that already received it.

## Decision

1. **Source-version edges** (migration 0182, `knowledge_derivations`). A derived version names
   every version it was built from: an acceptance summary is derived from every version the
   accepted task's runs received (receipts); a promoted reflection is derived from the versions
   its proposal cites. Edges are written only in the transaction that creates the derived version
   and are immutable.
2. **Quarantine** (`knowledge_quarantines`, `POST /v1/knowledge/{id}/quarantine`, If-Match on the
   version, reason required, owners and admins only: new action `knowledge.quarantine`). A
   quarantined version and every version transitively derived from it are _withheld_
   (`knowledge_withheld()`):
   - fresh retrieval excludes them: the shared search query (API search and the agents'
     `knowledge_search`) filters withheld versions;
   - a run that received a withheld version is _exposed_: `run_effect_fence()` now calls
     `knowledge_quarantine_fence()`, which raises
     `run_effect_refused: knowledge_quarantined: …` before the run's next model spend
     reservation, pool job, tool authorization or publication. The workflow ends it as failed. A
     run that received only clean versions proceeds. The message names no version (it may be
     restricted);
   - the check takes a tenant advisory lock shared; a quarantine takes it exclusively, so an
     effect authorized concurrently either commits first or is refused;
   - nothing is deleted or rewritten: receipts, the activity replay of a recorded
     `knowledge_search` result and the audit trail are unchanged. Quarantine is final in this
     slice (no release).
3. **Read-only reflection proposals** (`knowledge_reflection_proposals`,
   `knowledge_reflection_citations`). A person proposes a summary of a finished run
   (`POST /v1/agent-runs/{runId}/reflection-proposals`); it cites exactly the versions the run
   received. The proposal stays out of shared knowledge until a person decides
   (`POST /v1/reflection-proposals/{id}/decision`, If-Match). Promotion re-checks, under the
   shared quarantine lock, that no cited version is withheld (409 `knowledge_quarantined`), then
   records a `summary` item (source type `run_output`) with derivation edges. No model writes
   proposals in this slice; an LLM-drafted proposal can later use the same record.
4. **Visibility.** Every new row is readable only while the reader can read the versions it names
   (knowledge_items RLS: restricted versions are owner/admin-only). The impact view
   (`GET /v1/knowledge/{id}/quarantine`: sources, derived versions, exposed runs) and the lists
   therefore neither list nor count restricted versions for other roles. A derivation path
   through a restricted version is not followed for those readers.
5. The worker cannot read quarantines or edges; two narrow SECURITY DEFINER helpers answer for
   one version (`knowledge_withheld`) or for the fenced run (`knowledge_quarantine_fence`) using
   owner policies keyed on `app.definer = 'knowledge-quarantine'` and restore the caller's
   definer context.

## Consequences

- Error codes `knowledge_quarantined`, `reflection_unavailable`, `reflection_decided` (409).
- The knowledge item page shows quarantine state, a Quarantine action, the visible derived
  versions and exposed runs; the knowledge page lists quarantines and reflection proposals.
- Not covered: messages exchanged between agents outside knowledge receipts carry no edges yet;
  the legacy TypeScript test worker's search is not filtered (the shipped Rust worker is); a
  quarantined version cannot be released.
