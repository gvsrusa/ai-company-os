# ADR-0189: A tool batch must fit the remaining tool-call allowance before its first call

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** agent-runtime (policy), worker (workflow, run outcome)
- **Amends:** ADR-0092 (deadline before every effect), ADR-0122 (final-test repair),
  ADR-0184 (whole-answer checks)
- **Requirements:** RUN-003, RUN-012, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

The workflow judged some properties of a model answer as a whole before its first tool call
(token limit, content filter, incomplete answer, duplicate call IDs, ADR-0184). It checked the
tool-call allowance one call at a time. With one call left, a two-call answer (a write and its
test) ran the write and then stopped before the test. The run knew the batch size before making
the write. During a repair (ADR-0122) the same exhaustion went through the existing
"publish as it stands" path with a workspace that held half of the refused answer.

## Decision

1. `oversizedToolBatch(requested, usage, limits)` (`packages/agent-runtime/src/policy.ts`, pure):
   when at least one call is left and the answer asks for more than are left, it returns
   `{ requested, remaining, limit, reason }`. The reason reads
   `tool_batch_over_allowance: Requested 2 tool calls with 1 remaining. None of them ran; the
run's tool-call limit is 3`. An exact fit or a smaller batch returns null. When nothing is left,
   it also returns null: the per-call check keeps its `tool-call limit of N reached` reason and
   that path also runs none of the calls.
2. The workflow checks it once per answer, after the step's usage is recorded and after every
   other whole-answer check. The ADR-0184 ID check decides first, so a duplicate-ID batch that is
   also oversized fails as `ambiguous_tool_batch`. An oversized answer runs zero calls: no
   `TOOL_REQUESTED`, no effect authorization, no approval request and no delegated pool job.
   - Outside a repair the run ends `budget_exhausted`. The terminal event carries
     `oversizedToolBatch: { requested, remaining, limit }`.
   - During a repair the run finalizes the workspace from before the refused answer through
     `endRepair`. That path runs the usual clean-copy tests and publication gates: publish only if
     final tests pass (ADR-0169) and repository change required (ADR-0179). The output names the
     reason, and the terminal event carries the same counts.
3. The per-call deadline and cancellation checks inside the batch stay as they are. A batch that
   fits can still stop between calls when the deadline passes (ADR-0092).
4. Patch `tool-batch-fits-allowance-v1`. `patched()` is consulted only when an answer is oversized.
   Histories recorded before the check, where such a batch ran call by call until the per-call
   check stopped it, replay as recorded (fixture `agent-run-pre-tool-batch-fit.json`).

Hosted and private runs share this code, because the check runs in the workflow before any
activity or pool job. No migration, no contract change and no private worker release are needed.

## Consequences

- A model that asks for more calls than are left gets nothing done in that turn. The run ends
  or, during a repair, finalizes the earlier workspace. It never ends with half an answer applied.
- The run finder's Stopped because does not yet classify `oversizedToolBatch` separately. These
  runs are found with the other budget exhaustions.

## Proof

`tests/integration/tool-batch-fit.api.test.ts` covers hosted and private runs: an oversized
write-and-test batch, an exact fit, a duplicate-ID batch that is also oversized, a repair whose
fix-and-test batch is refused, a deadline crossed during a batch that fits, and replay of the
pre-change history and of every history recorded in the suite.
`packages/agent-runtime/src/tool-batch-fit.test.ts` covers the pure check.
