# ADR-0184: Unique tool-call IDs per model answer, and publication stop causes in the run finder

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** agent-runtime (adapters), worker (workflow, run outcome), api (search), contracts, web
- **Amends:** ADR-0097 (answers that are not acted on), ADR-0137 and ADR-0147 (bounded window),
  ADR-0162 and ADR-0183 (run finder "Stopped because"), ADR-0169 (publish only if final tests
  pass), ADR-0179 (repository change required)
- **Requirements:** RUN-012, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Ambiguous tool batches.** The adapters keep a provider's tool-call ID or generate `call_<i>`.
   The workflow runs a batch's calls in order, and the conversation, the provider and the bounded
   window (ADR-0137 `shortTurn` pairs results with arguments by ID) all associate a result with its
   call by ID. Two calls sharing one ID ran as two separate operations, and their results could
   later be paired with the wrong call. A generated `call_1` could also collide with an explicit
   provider ID `call_1` in the same answer.
2. **Unfindable publication failures.** A founder asking "which implementation attempts produced no
   pull request?" could filter the run finder by repeated reads (ADR-0183) but not by the two
   explicit publication failures: a run that had to change the repository and whose final files
   changed nothing (ADR-0179), and a run whose final tests withheld its publication (ADR-0169).
   Their terminal events carried only free text, so they were `unavailable`.

## Decision

### 1. Tool-call IDs are unique within one model answer

- `assignToolCallIds` (`packages/agent-runtime/src/tool-call-ids.ts`, used by the OpenAI-compatible
  and Ollama adapters) keeps every explicit ID as it is (duplicates included) and generates
  `call_<i>` for a missing one, or `call_<i>_<n>` (smallest free `n`) when an explicit or earlier
  generated ID already has it. A generated ID never collides.
- `ambiguousToolBatch` judges the whole batch. When two or more calls of one answer share an ID, the
  workflow ends the run `failed` with `ambiguous_tool_batch: … (calls 1 and 2) …; none of its tool
calls ran and nothing was published`. The check runs after the model step has recorded its usage
  (once), after the deadline, token-limit, content-filter and incomplete-answer checks (their
  precedence is unchanged), and before the first tool of the batch, any approval, any publication
  or any pool workspace job. It applies to hosted and private runs alike, since both return the
  step to the same workflow.
- The terminal event records `ambiguousToolCalls: { calls, positions }` (1-based positions of each
  duplicate group, at most 32 groups of 32). It records neither the IDs (provider data) nor any
  argument. The run inspector's "Why it stopped" names the positions.
- IDs need to be unique only within one answer. A later turn may reuse an earlier ID, and identical
  tool names with distinct IDs run as before.
- The workflow branch is gated by the patch `unique-tool-call-ids-v1`. Histories recorded before
  it, where such a batch ran call by call, replay as recorded (fixture
  `agent-run-pre-unique-call-ids.json`).

### 2. "Required repository change missing" and "Final tests withheld publication"

- When the workflow ends through the empty-change branch (`endUnchanged`, including after an
  exhausted repair) or the withheld branch (`endWithheld`, including an exhausted repair), it
  passes the deciding event's sequence (the publication attempt's sequence + 1, where both
  publication paths record it) to `finishRun`. Workflows without the ADR-0092 fence pass none.
- `finishRun` cites that event on the `RUN_FAILED` event as `repositoryChangeMissing: { seq }` or
  `publicationWithheld: { seq }`, but only when the run is ending `failed` and this run recorded an
  event at that sequence of that type. For an empty change, that event must also be the decision
  that offered no correction. A cancellation never carries one.
- The run finder (`runStopFrom`) adds the causes `repositoryChangeMissing` and
  `publicationWithheld`. It classifies a failed run with one of these causes only when the cited
  sequence is a well-formed integer and names this run's own `REPOSITORY_CHANGE_MISSING`
  (`correction: 'none'`) or `PUBLICATION_WITHHELD` before its terminal event. A malformed,
  mismatched, later or cross-run citation, and a historical row with only a free-text reason,
  stay `unavailable`. An empty answer that a correction turned into a published change succeeded,
  so it never appears under these causes. The cause is in the same WHERE as text, state and
  project, before the keyset, and it already binds the cursor (ADR-0162).
- `SearchRunStop.publication` (optional, present only for these two causes) links the deciding
  event (`decided: { seq, place }`). For an empty change it shows the recorded `baseSha` and
  `paths`. For a withholding it shows the withheld report's `testResult` and the `revision` it
  tested. Each value is null when it was not recorded in that shape. The palette's Runs mode offers
  both causes and opens the result at the deciding event.
- Searching reads only structured stored fields. It makes no workflow or provider call. No
  migration is needed: the citation is a payload field of an existing event type.

### 3. Private worker release

The private worker reports `aicos-private-worker/1.5.0`. This round's version-gated pool feature
uses that release constant. The checks in this ADR are platform-side and need no pool feature.

## Consequences

- A model that reuses one ID inside an answer gets no partial execution. The founder sees which
  positions collided and can retry. Nothing is lost, because no tool ran.
- Runs that produced no pull request because of an empty change or a withheld publication are
  findable across projects, with a link to the exact decision.
- Runs that ended this way before this change stay `unavailable`, because the platform cannot
  verify their free-text reasons.

## Verification

`packages/agent-runtime/src/tool-call-ids.test.ts`, `apps/web/src/components/messages.test.ts`,
`tests/integration/ambiguous-tool-batch.api.test.ts` (hosted and private, zero writes, approvals
and publications, usage once, a generated-ID collision, distinct IDs, ID reuse in a later turn,
pre-change and recorded history replay), `tests/integration/run-stop-publication.api.test.ts`
(classification, malformed and cross-run evidence, exclusions, project filter, cursor binding,
tenant isolation, no provider calls), and the finder sections added to
`tests/integration/repository-change-required.api.test.ts` and
`tests/integration/publish-only-if-green.api.test.ts` (an empty tree after correction, a write
reverted to the base bytes, a failed gated final test and an exhausted repair, recorded by the real
workflow).
