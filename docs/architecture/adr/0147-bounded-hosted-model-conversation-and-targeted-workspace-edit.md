# ADR-0147: Bounded hosted model conversation, and a targeted workspace edit

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime, database, web
- **Amends:** ADR-0137 (bounded private conversation), ADR-0136 (bounded reads), ADR-0127
  (working copy from durable records), ADR-0132 (version-sensitive pool jobs)
- **Requirements:** RUN-005, RUN-012, NFR-010

## Context

1. ADR-0137 bounds the conversation a private-pool model step carries. A hosted run still put
   the whole accumulated `messages` array (every earlier file read, write and tool result) into
   each `modelStep` activity input. The input is a Temporal payload recorded in the workflow
   history, so a long run's input and history kept growing even when the next change was tiny.
2. `workspace_write` needs the complete new content. Changing one line of a large source file
   spends output allowance on the whole file and gives the model room to drop unrelated code.

## Decision

### Hosted model conversation

- The workflow applies the ADR-0137 window (`modelWindow`) to a hosted step **before the
  activity is scheduled**. The bound is `HOSTED_MODEL_INPUT_MAX_BYTES` (512 KiB), measured over
  the whole serialized activity input: the envelope token, sequence, route index, usage, tools,
  the window record (measured at its largest), the messages, and `HOSTED_PAYLOAD_OVERHEAD_BYTES`
  (256) for the payload encoding. There is no message cap for hosted steps.
- It keeps the pinned instructions and run brief, every kept repair request and the latest turn
  as they are, and complete call/result pairs. Older turns are shortened to factual records,
  then left out oldest first, named by one platform note. The notes name "the platform's model
  request limit" (`transport: 'hosted'`); private wording is unchanged.
- `MODEL_REQUESTED` records `window`: `messagesSent`, `messagesTotal`, `bytesSent`, `bytesTotal`,
  `bytesOmitted`, `shortenedTurns`, `omittedTurns` and `limitBytes`. The run inspector adds a
  short note to the step when turns were shortened or left out.
- If even the indispensable input is over the bound, nothing is scheduled: no `MODEL_REQUESTED`,
  no spend reservation, no provider call. The run fails with `model_input_too_large: … makes the
model request N bytes, more than its limit of 524288 bytes; nothing was sent to the model`.
  `RUN_FAILED` carries `jobTooLarge {bytes, limitBytes, messages}`. The web explains it in plain
  words.
- The fallback route and retries use the same activity input, so the bound covers them too.
- The change is behind the patch `hosted-bounded-model-window-v1`, decided once per hosted
  workflow. Hosted histories recorded before it, where every step carried the whole
  conversation, replay as recorded (`tests/fixtures/histories/agent-run-hosted-pre-window.json`).

### Targeted edit (`workspace_edit`)

- Arguments: `path`, `revision` (`sha256:<hex>` of the file's bytes), `oldText` (the exact
  existing text, not empty), `newText` (may be empty), and optional `start` (byte offset of
  `oldText`, required when it occurs more than once).
- **A read supplies the revision.** When the run offers the edit, a whole-file `workspace_read`
  result, or a page that holds the whole file, includes `revision`. Write and edit results
  already give `sha256`, which is the next revision.
- Checks run before anything is written, in this order: write path rules (blocked metadata
  directories, symlinks); the file exists and is at most 200,000 bytes; it is UTF-8 text without
  NUL; the revision is the file's current digest (`stale_revision`); `start` is on a character
  boundary (`split_character`); the bytes at the range are `oldText` (`text_mismatch`) or, without
  `start`, `oldText` occurs exactly once (`ambiguous_text`); and the result is at most 200,000
  bytes (`size_limit`). These are deterministic ADR-0137 refusals: `TOOL_FAILED` carries
  `refusal`, and the repeated-refusal cutoff applies. A refused edit changes nothing on disk or
  in the records.
- The edit is recorded like a write: `TOOL_SUCCEEDED` with `path`, `artifactId` (the edited
  file's whole content), `sha256` and `bytes`, plus `revision`, `start`, `removedBytes` and
  `insertedBytes`. The write-history reader (`recordedWrites`, `recordedWriteDigests`) includes
  `workspace_edit`. Crash recovery, the clean-copy test and publication therefore rebuild the same
  tree. The ADR-0127 pending sidecar covers an edit that reached disk but never committed.
- **Not a new grant.** A run granted `workspace_write` may use the edit. The edit is offered
  (advertised in the tools and the system prompt, and accepted by `runTool`) only where the
  executor implements it: always on the platform worker, and on a private pool only when an
  online worker of the pool reports a recognized release that has it
  (`aicos-private-worker/0.7.0`; `poolWorkerHas`). The decision is made once when the run starts
  and recorded as `RUN_STARTED.offeredTools`. A call on a run that does not offer the edit is
  refused (`TOOL_REJECTED`) and nothing runs.
- **Private pools.** The job is `workspace_tool` with `name: 'workspace_edit'` and
  `edit: {maxSerializedBytes}`. The platform derives that number from the run's records: the
  publication and rebuild measured with the path's content empty, so the pool refuses an edit
  whose content would make either job exceed the job limit, before it writes. The path and file
  counts are checked on the platform first, as for a write. The pool answers
  `{status: 'edited', path, content, sha256}`. The platform accepts it only when the digest
  matches the content, the content is within the write limit and contains `newText`, and, when
  the run's records hold the file's previous content, the result is exactly the edit recomputed
  on the platform.
- Migration 0130: `pool_jobs.needs` adds `workspace_edit` for such jobs, `pool_jobs.operation`
  names it, and `auth.worker_pool_lease` knows the feature (otherwise as 0129). A known-old
  release passes the job over. A worker whose strict input refuses it anyway (an unrecognized
  build) is reported to the agent as a tool error ("older than aicos-private-worker/0.7.0 …;
  nothing was changed"), and the run continues. `PRIVATE_WORKER_VERSION` is `0.7.0`.

## Consequences

- Long hosted runs have a bounded per-step payload and slower history growth. The model sees
  older exchanges as short records and can read files again.
- A one-line change to a large file costs the changed text, not the file.
- Pools that need the edit must run `aicos-private-worker/0.7.0` or later. Older pools keep
  working without the edit offered.

## Verification

- `packages/agent-runtime/src/window.test.ts` (hosted wording, `fullBytes`, a short conversation
  unchanged), `apps/worker/src/workspace-edit.test.ts` (multibyte edit, every refusal, path rules),
  `packages/domain/src/pools.test.ts` (features, `poolWorkerHas`),
  `apps/web/src/components/messages.test.ts`.
- `tests/integration/hosted-window-and-edit.api.test.ts` (real PostgreSQL, Keycloak, Temporal,
  Docker sandbox, private pools over HTTPS). A hosted run passes the bound through large
  overwrites, a fallback, an edit, a worker restart that loses the working copy, five refused
  edits and a test repair, and publishes exactly the tested tree. An irreducible hosted step
  makes no provider call and holds no reservation. A short run sends everything. A compatible
  pool edits, is interrupted, rebuilds, tests and publishes byte for byte. An older pool is not
  offered the edit, and a misreporting pool's refusal changes nothing. The pre-change hosted
  fixture and every history recorded in the file replay.
