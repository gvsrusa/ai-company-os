# ADR-0137: Bounded private model conversation and the repeated refusal cutoff

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime
- **Amends:** ADR-0046 (pool job size), ADR-0119 (output allowance in the model job), ADR-0122
  (final-test repair), ADR-0136 (private publication limit at write time)
- **Requirements:** RUN-012, RUN-006, NFR-002

## Context

Every model step of a private-pool run is one pool job that carries the whole conversation. A
successful `workspace_write` leaves the full file in the assistant's historical tool arguments and
every page of a paged read stays in the tool results, so a run that fits both its publication and
its rebuild limit (ADR-0136) could still fail with `PoolJobTooLarge` on a later model step, after
the founder paid for everything before it. The pool contract also caps a call at 500 messages.

Separately, a model can submit the same invalid path or oversized write over and over. The loop
recorded each refusal and went on until a general budget (steps, tool calls, time) ran out, which
spends money and tells the founder nothing about the actual problem.

## Decision

### Bounded model-facing conversation (private runs)

- The workflow derives the conversation one call sends (`packages/agent-runtime/src/window.ts`,
  pure and deterministic, exported as `@aicos/agent-runtime/window`). The run's own record is
  unchanged: the workflow's message list, events, artifacts and publication inputs stay intact.
- Always kept as they are: the pinned messages (instructions and run brief), every message the
  workflow marks as kept (the current ADR-0122 repair request) and the latest turn (the last
  assistant message with all of its tool results, or the corrections after it).
- When the job is over the limit, older turns are, oldest first, (1) shortened: tool-call string
  arguments over 256 characters become `[N bytes left out of this earlier call by the platform]`,
  tool results over 512 bytes become a short factual record in the untrusted-data wrapper
  (operation, path, recorded outcome; a committed write carries its verified `sha256`, a refused
  one says nothing was written; pages give `start`/`end`/`size`, never content), long assistant
  text is cut; then (2) left out as whole turns (an assistant message with all its results, so
  call/result pairing holds), named by one platform note that says nothing was undone and that
  `workspace_read`/`workspace_list` can look again. The message cap is applied first (shortening
  removes no message).
- The size is the UTF-8 JSON of the whole job for the route actually called, with its endpoint,
  tools and output allowance, computed exactly as `Buffer.byteLength(JSON.stringify(job))` (a
  workflow-safe UTF-8 counter). A fallback call is fitted again for its own (larger) endpoint.
- Before a step's spend hold is opened, `poolStepPlan` receives the indispensable payload (the
  conversation with every older turn left out, plus the tools) and adds the job fields of the
  step's route and of its fallback (the next route, when it resolves). Over the 1 MB job limit
  or over 500 messages, it records `MODEL_FAILED` with `jobBytes`, `limitBytes` and
  `messagesSent`, reserves nothing, dispatches nothing, and the run ends `failed` with
  `model_job_too_large: …` (the `RUN_FAILED` payload carries `jobTooLarge`).
- Gated by the patch marker `pool-bounded-model-window-v1`: histories recorded before it replay
  with the whole conversation as recorded. Hosted runs are unchanged (no job limit applies).

### Repeated deterministic refusal (hosted and private)

- Narrow scope: refusals of `workspace_list`, `workspace_read` and `workspace_write` that are
  structured and deterministic (the platform's `ToolInputError` on either executor: an invalid
  path, a size limit, a stale cursor, a missing file; a pool's `error` result for such a call).
  Test runs, authorization refusals (`TOOL_REJECTED`), provider and pool outages, lost working
  copies and invalid pool results never count.
- Each such refusal gets a key: sha256 over the normalized operation, the sha256 of the
  arguments' canonical JSON (keys sorted), a refusal code (`path_refused`, `size_limit`,
  `not_found`, `stale_cursor`, `invalid_input`), the message's digest and the run's committed
  workspace state (ADR-0127). `TOOL_FAILED` records `refusal` and `argumentsSha256`.
- The workflow judges each complete batch: a batch made only of refusals has a signature (its
  distinct keys); any other batch, a final answer or a repair request resets the streak, so a
  successful sibling, a changed path, smaller content or a changed workspace always lets the run
  continue. The same signature in two consecutive batches adds one platform correction message;
  a third consecutive one ends the run before another model step: `failed`, reason
  `repeated_tool_refusal: … refused at events #a, #b, #c. Nothing was published.`, `RUN_FAILED`
  payload `repeatedRefusal: { tool, code, seqs }`. Usage already incurred stays recorded; the
  stop goes through the same non-cancellable `finishRun` (a committed cancellation still wins).
  During an ADR-0122 repair the cutoff ends the repair like an exhausted allowance: the workspace
  is published as it stands, with its own test result.
- Gated by `repeated-tool-refusal-v1`; replay of a recorded run stops at the same sequence.
- The run inspector's "Why it stopped" names the tool, the refusal and links to the refused
  events; `runFailureText` explains both new reasons in plain language.

## Consequences

- A long private run can keep working after its full conversation outgrows one job; the model
  sees short records of older work and reads files again when it needs them, which can cost
  extra read calls (each one counts as a tool call).
- A step that cannot fit even its indispensable conversation (for example one batch whose
  results alone exceed 1 MB) fails visibly with its measured size and no charge for that step.
- The refusal cutoff is deliberately narrow; other repeated failures still end at the general
  budgets. Widening it needs another decision.
- No migration: the new event payload fields live in existing `run_events.payload`.
