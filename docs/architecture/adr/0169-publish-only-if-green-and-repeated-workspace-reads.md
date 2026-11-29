# ADR-0169: Publish only if the final tests pass, and stop an agent that keeps reading the same page

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, worker (platform and private pool), agent-runtime, api, contracts, web
- **Amends:** ADR-0074 (draft on a failing report), ADR-0122 (verified publication and one
  repair), ADR-0137 (repeated refusal cutoff), ADR-0161 (start from these files), ADR-0164
- **Requirements:** RUN-005, RUN-012, NFR-002

## Context

1. A founder can authorize one repair of a failing final test (ADR-0122). When the final
   verification still fails, or the repair runs out of allowance, the run publishes a draft pull
   request anyway. Delegating debugging also authorized a stream of failing pull requests.
2. File recovery (ADR-0161) refuses any run whose publication was authorized without a recorded
   pull request (`publication_unresolved`), because a provider write may have happened. A run
   that decided _not_ to publish before any write was indistinguishable from one interrupted
   mid-publication.
3. The core loop stops repeated deterministic tool **refusals** (ADR-0137). A model can also
   spend its whole allowance successfully reading the same unchanged page.

## Decision

### Publish only if the final tests pass

- `RunStart.publishOnlyIfGreen` (default false) is pinned at start: `agent_runs.publish_only_if_green`
  (migration 0152, insert only, no UPDATE grant for any role, `CHECK` that the run snapshotted a
  test profile), `RUN_QUEUED.publishOnlyIfGreen`, `AgentRun.publishOnlyIfGreen`. Like the repair
  option it needs a task with a repository and workspace tools, else `409 publish_gate_unavailable`.
  Run intents and plan launches do not set it (yet).
- The decision is made on the **clean-copy report of the final workspace revision** inside the
  publication step, after the repair decision (a repairable first failure is still returned
  once) and before any repository write. Anything but a pass withholds: `failed`, `timed_out`,
  `no_tests`, `all_skipped`, `unreadable_report`, `missing_dependencies`, `unsupported_runner`. An
  earlier passing `run_tests` never counts. The activity reads the choice from the run row, never
  from the workflow.
- Withholding records `SANDBOX_EXECUTED` (`publication: 'withheld'`) at the publication's sequence
  and `PUBLICATION_WITHHELD` (revision, log artifact, digest, report, deletions, `afterRepair`) at
  sequence + 1, in the same transaction. A retried publication (plan, hosted activity or pool
  record) of that attempt returns the recorded decision instead of testing again.
- The run ends `failed` with `publication_withheld: …` naming the outcome, command, exit code,
  counts and revision, and that nothing was written. An exhausted repair allowance (steps, tool
  calls, tokens, a refusal or read cutoff) withholds the workspace as it stands instead of
  publishing it.
- **Private workers**: the publish job carries `onlyIfGreen: true`; aicos-private-worker/1.2.0
  returns `withheld` (no branch, commit or pull request; the base tarball read is the only provider
  call) when its report does not pass. The job needs the pool feature `publish_only_if_green`
  (generated `needs`); like a planning call, only a recognized release that has it may lease it
  (`poolWorkerLacks`, and the lease function's default for an unjudged version). A run with the
  option on a pool with no such worker online ends at start (`publish_gate_unavailable`) before
  any model call or job. Older workers refuse the field anyway (strict input). The platform
  re-checks with its own report: a `withheld` it did not ask for, or that passed, and a
  `published`/`conflict` for a failing tree it asked to withhold, are refused (`PoolResultInvalid`).
- **File recovery** accepts a run whose every publication authorization is settled at sequence + 1
  by `PUBLICATION_WITHHELD` or `TEST_REPAIR_REQUESTED`, provided it recorded a withholding. Every
  other authorized-but-unrecorded publication still refuses (`publication_unresolved`), so older
  runs keep their behavior and a genuinely ambiguous provider write is never recovered from.
- `RunEvidence.withheld` cites the event; the run inspector shows **Publication withheld** (result,
  command, exit code, revision, log digest, the event link and **Start a run from these files**)
  and the option under the run's facts; the start form offers **Publish only if final tests pass**.

### Repeated successful workspace reads

- Each successful `workspace_read` (hosted result, or a private result after the platform
  re-validated it) is keyed over the canonical path, the requested cursor and page size, the
  returned revision and the returned page (byte range, file size, continuation, digest of the
  content). Only the key, path, range and continuation reach the workflow; file contents never.
- A complete batch made only of such reads has a signature (keys in order). Any other batch
  (another tool, a refusal, a write, a test run) resets it, and so does a different page or
  revision. The same signature twice in a row earns one correction naming the path, the byte
  range and the available continuation; a third ends the run `failed` with
  `repeated_workspace_read: …` and `repeatedRead {tool, path, seqs}` on the terminal event.
  During a repair it ends the attempt through the repair stop, so the run's publication choice
  decides (withheld, or published as it stands). `RunEvidence.repeatedRead` cites each read.
- Versioned with the workflow patch `repeated-workspace-read-v1`; histories recorded before it
  replay unchanged (their activity results carry no read key).

## Consequences

- A founder can delegate debugging without authorizing failing pull requests, and continue from
  the attempt's exact edited and deleted paths.
- Private pools need 1.2.0 for runs with the option; such runs on older pools stop at start.
- The publication check (ADR-0167) is not adapted: a withheld run has nothing on GitHub.

## Tests

`tests/integration/publish-only-if-green.api.test.ts`,
`tests/integration/repeated-workspace-read.api.test.ts`,
`apps/worker/src/publish-gate.test.ts`, `packages/agent-runtime/src/read-streak.test.ts`,
`packages/domain/src/pools.test.ts`.
