# ADR-0119: The remaining output allowance is enforced on local Ollama and private-pool calls

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** agent-runtime, worker
- **Amends:** ADR-0069 (call bounds), ADR-0046 (pool job protocol), ADR-0102 (post-response
  token limit)
- **Requirements:** RUN-005 (budgets), RUN-007 (local models), RUN-012 (private pools),
  NFR-010

## Context

ADR-0069 gives every model call an output ceiling: the per-call maximum (4096), never above
what the run's pinned `maxTotalTokens` leaves. The OpenAI-compatible adapter sent it as
`max_tokens`. Two paths dropped it:

- The Ollama adapter sent `temperature` and `seed` but no `num_predict`, so a local model
  could generate far past the allowance. Planning uses the same adapter, so it had the same gap.
- A private-pool model step (ADR-0046) carried no allowance in its job, and the pool called its
  adapter without `maxOutputTokens`.

In both cases a founder could wait for a long generation that the ADR-0102 post-response check
then threw away.

## Decision

- **One allowance, computed on the platform.** `stepOutputAllowance(maxTotalTokens, ...usage)`
  (agent-runtime) is `outputCeiling` over the largest of the usages given. On the platform,
  `modelStep` gives it the run's recorded usage (`agent_runs.usage`, read in the step's
  transaction) and the usage the workflow carries. On a pool, `poolStepPlan` does the same with
  the pinned `run.limits`. Planning gives the usage of the routes it already tried. A stale copy
  can only make the allowance smaller. The call's fallback uses the same allowance: a failed
  first call records no usage.
- **Ollama enforces it.** `OllamaAdapter` sends the allowance as `options.num_predict` and
  declares `boundsOutput`. It also has `serializeRequest`, so the body it sends is the body the
  ADR-0069 reservation digests. Sampling is unchanged (`temperature 0`, `seed 7`). A call
  without an allowance sends no `num_predict`. Local inference is still free, so no money is
  reserved; only the digest is recorded.
- **Pool jobs carry it.** `PoolModelInput.maxOutputTokens` is an integer from 1 to 4096.
  `poolStepPlan` returns it, and the workflow puts it on the step's job and on its fallback job.
  The pool sends the smaller of the job's allowance and its own optional cap
  (`PRIVATE_POOL_MAX_OUTPUT_TOKENS`, 1–4096) to its adapter. If a job from an older platform
  has no allowance, the pool uses its own cap, or sends none as before.
- **Versioning.** Every private worker released since the pool contract started (03302d1)
  parses `PoolModelInput` strictly and refuses unknown fields with `PoolInputInvalid` before any
  model call. Because of that, the new field itself is the job's version marker: an older
  worker cannot accept a job that requires enforcement and run it silently. The platform names
  that refusal for what it is. A failed `model_step` job reported `PoolInputInvalid` about
  `maxOutputTokens` ends the run with `PoolWorkerOutdated: pool_worker_outdated: … upgrade the
private worker (aicos-private-worker/0.3.0 or later)`, which cannot be retried, and records no
  usage. The private worker version moves to `aicos-private-worker/0.3.0`. No lease-protocol
  or database change is needed, so no migration is needed (0106 is unused).
- **The post-response check stays.** Prompt tokens also count against `maxTotalTokens`, and a
  provider can over-report or exceed its allowance. ADR-0102 still decides after the response:
  an answer that takes the run over its limit has its usage recorded and starts nothing (no
  tool call, no publication). A cut-off answer (`done_reason: length`) under the limit is still
  ADR-0097's incomplete answer.
- **Temporal replay.** The workflow adds no command. It copies `plan.maxOutputTokens` onto the
  job input only when the recorded `poolStepPlan` result has it. Histories recorded before this
  change, whose results have no allowance, replay exactly as recorded. Activity inputs are not
  compared on replay, so no patch marker is needed.

## Consequences

- A small remaining allowance now shortens local and pool generation instead of being
  discovered after it.
- A company running a pool worker older than 0.3.0 must upgrade it before pool runs work again.
  The run's failure reason says so, and no model call is made.
- Tests: `tests/integration/output-allowance.api.test.ts` covers the following with real
  PostgreSQL, Keycloak, Temporal, the HTTPS pool loop and an Ollama stand-in that shows the
  request on the wire:
  - outgoing `num_predict` on the platform and the pool, fallback included;
  - the leased job inputs;
  - a pool cap;
  - an over-limit answer with a valid tool call (usage recorded, no tool, no publication);
  - planning and its fallback;
  - an older pool worker;
  - the real local `qwen3:4b` stopping at `num_predict`;
  - replay of a pool history with a fallback recorded before the change
    (`tests/fixtures/histories/agent-run-pool-pre-output-allowance.json`).

  Unit tests are in `packages/agent-runtime/src/spend.test.ts` and
  `apps/worker/src/pool.test.ts`.
