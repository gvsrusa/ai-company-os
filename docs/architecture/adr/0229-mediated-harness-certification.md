# ADR-0229: Mediated external harness certification on a private installation

- **Status:** Accepted (control plane, receipts and adapter; live certification and launch
  disabled pending queue 2a/2b)
- **Date:** 2026-12-08
- **Source:** Cowork slice 12 "Certify one mediated external harness on a private installation"
  (`docs/design/cowork/BATCH4.md` §12, `docs/design/cowork/DECISIONS.md` Batch 4), decided under
  the founder's delegation.
- **Related:** ADR-0045 (CLI harness execution restriction, unchanged), ADR-0220 (installation
  CLI inventory), ADR-0204 (runtime selection and retirement), ADR-0207 (credential broker)

## Context

Slice 11 lets an enrolled private installation report which coding-agent CLIs it has. Founders
want to run one of them (Codex CLI first, one separately licensed test installation) as an
employee's harness. A harness drives its own agent loop: its model calls, MCP tool calls,
commands and file changes are all effects the platform must authorize, meter, stop and clean up.
ADR-0045 forbids executing any harness until a real binary is verified in an isolating sandbox
with recorded identity and cost.

Two platform proofs this needs are open in `tasks/todo.md`. **2a**: no isolating runtime (gVisor,
Kata, Firecracker) is qualified; this host offers only `runc`. **2b**: the broker mediates only
scoped REST `GET` reads; model and MCP effects, credential cutoff for harness jobs, and canary
replacement and drain are unproven. Detection under slice 11 satisfies neither.

## Decision

1. **The tuple is the unit of certification.** Installation, detected binary version and executable
   digest, adapter (`codex_exec`) and adapter version (`1.0.0`), protocol (`codex-exec-jsonl/1`),
   transport (`stdio`), mode (`readOnly` only; full-auto, another transport and another
   binary/version each need their own evidence), runtime, and the effective MCP configuration
   digest. Only Codex has an adapter; every other catalog backend is `unsupported`.
2. **States** are derived on every read (`GET …/harness-certification`, owners and admins):
   `notDetected`, `detected` (a prerequisite is unmet), `offline` (offline host or expired report),
   `unsupported`, `eligibleForTest`, `certified` (a current, unrevoked tuple matches the detected
   binary), `drifted` (the newest certification is for another binary or version) and `revoked`
   (installation, pool or tuple). Certified modes are listed only for the binary detected now, and
   only those may ever be offered to launch.
3. **Prerequisites carry their observer.** Each attempt is decided on nine checks, each labelled
   `platform`, `customerHost` (the installation's own report, such as binary detection) or
   `notObserved`. Nothing unobserved counts as met (contract and database). The five 2a/2b proofs
   are fixed facts of the build (`PLATFORM_PROOFS` in the API, `PlatformProofs::current` in the
   adapter), never inferred from a worker's report.
4. **Attempts are immutable receipts.** `POST …/harness-certification/attempts` (owner/admin,
   optional `Idempotency-Key`) takes the version and digest the person reviewed; any other current
   detection, an offline or revoked installation, or none answers 412 and records nothing. The
   attempt records the tuple, the detection report it was pinned from, the checks, outcome, code,
   reason, usage disposition and token counts, exit and cleanup receipts and the resulting run.
   **While live execution is disabled every attempt is `refused`**: the database's insert policy
   for `app_runtime` admits only `refused`, so no login role can record an executed outcome. A
   refusal has no runtime, usage, exit, cleanup or run (CHECK).
5. **Certification and revocation.** A tuple row exists only for a `passed` attempt (every check
   met, usage known or fenced, receipts present) that it repeats exactly (trigger); no login role
   may insert one. `POST /v1/harness-tuples/{id}/revocation` records one current, terminal
   revocation per tuple; repeats return the original.
6. **Launch fence.** `run_harness_tuples` pins the tuple a run used; its insert trigger calls
   `harness_tuple_fence`, which refuses a tuple that is `revoked`, of a revoked pool or
   installation, `offline`, `runtime_retired` (ADR-0204 retirement of its container runtime),
   `not_detected`, `stale` or `drifted`, and answers `unknown` to a caller who is not an active
   member. No login role may insert a pin yet: there is no qualified launch path. Runs already
   started keep their recorded tuple.
7. **The adapter** (`crates/worker-execution/src/harness.rs`) verifies the executable digest before
   launch, generates the effective configuration (MCP servers and `enabled_tools` from current
   grants, model provider) with every endpoint at the broker and only a per-run broker token
   variable, clears the environment, runs in a new process group on the pinned workspace, reads the
   `exec --json` stream with line and total bounds, observes every MCP call against the permitted
   `(server, tool)` set (file changes and web search are never permitted in read-only mode),
   stops the whole tree on a denied effect, malformed output, output limit, time limit or stop
   request, removes the per-run home, checks the workspace digest is unchanged, and reports exit,
   usage (unknown when not reported, never zero), operations and cleanup. `run` requires a
   `Qualified` value that only `live_gate` with every platform proof can produce, so no production
   path can start a harness. Its tests use local `/bin/sh` stand-ins: they prove the adapter's
   mechanics, never a Codex tuple, and no tuple is certified on their evidence.

## Consequences

- Owners and admins see, per installation, what a Codex test would pin, which prerequisites are
  unmet and who observed each, certifications, drift and revocation; they can record a test
  request, which is refused with its checks, and nothing runs, is dispatched or charged.
- ADR-0220's inventory reports `certified` only for a current unrevoked tuple matching the
  detected binary; `eligibleNow` stays false while live execution is disabled.
- ADR-0045 and its RUN-007 traceability entry are **not** amended: no tuple has passed.
- To enable live certification: qualify an isolating runtime (2a) and the broker's model and MCP
  mediation, credential cutoff and replacement/drain (2b); record those proofs in
  `PLATFORM_PROOFS`/`PlatformProofs::current`; add a worker-side definer that records executed
  outcomes and certifies a passing tuple; broker endpoints `…/v1/harness/model` and
  `…/v1/harness/mcp/{server}`; the integrator wires launch through the authorized task/run path,
  rechecking sponsor, grant, spend, stop and tuple currency at each effect; then run the licensed
  binary in CI on the qualified runtime and amend ADR-0045 for that tuple only.

## Alternatives considered

- **Certify on detection plus a smoke run on the host.** Rejected: unisolated, unbrokered, and
  exactly what ADR-0045 forbids.
- **Hide the test control until qualification.** Rejected: the refusal receipt with its checks is
  the operator's evidence of what is missing, and the same path records executed attempts later.
- **Record stand-in runs as certification evidence.** Rejected: a stand-in proves adapter
  mechanics, not the licensed binary's behaviour (ADR-0045, fixtures refused).
