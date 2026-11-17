# ADR-0045: Third-party CLI harness adapters are blocked by unavailable harnesses

- **Status:** Accepted (BLOCKED-EXTERNAL)
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD RUN-007 ("Add adapters for additional commercial models, open-weight
  inference, and CLI harnesses."); complements ADR-0034 decision 11

## Context

RUN-007 has three parts. Open-weight inference and commercial providers with an OpenAI-compatible
API are built (`OpenAICompatibleAdapter`, the Ollama adapter, company-scoped `model_endpoints`,
ADR-0034). Proprietary non-OpenAI-compatible APIs are blocked by unavailable credentials
(ADR-0034 decision 11). The third part, **CLI harnesses** — third-party coding-agent command-line
tools that run their own agent loop against a workspace — had no recorded decision.

No such harness binary, licence or credential is available in this environment or in CI. An
adapter that has never executed the real tool cannot be verified: its argument handling, output
parsing, exit codes, sandbox needs and cost reporting would all be guesses. The project forbids
fake adapters and untested integrations presented as working.

## Decision

1. **No CLI harness adapter is shipped.** RUN-007's CLI-harness part is **BLOCKED-EXTERNAL**:
   blocked by the absence of a harness to run and verify, not deferred by design. No stub,
   placeholder adapter, simulated output or "coming soon" option is added. A model route naming a
   provider without a registered adapter keeps failing the run explicitly
   (`ModelRouteUnavailable`, ADR-0034).
2. **Extension points** a harness adapter must use when one becomes available:
   - `ModelAdapter` (`packages/agent-runtime/src/model.ts`): the provider-neutral contract
     (`id`, `provider`, `model`, explicit `pricing`, `chat`). A harness that exposes a
     request/response or OpenAI-compatible interface plugs in here and is registered in the worker's
     `modelRegistry` (`apps/worker/src/models.ts`). Its id and version are recorded on every run
     (`agent_runs.adapter_id`/`adapter_version`, RUN-011); errors map to `ModelError` with an honest
     `transient` flag so fallback stays within policy (RUN-008, NFR-010).
   - The **sandboxed workspace-tool harness**: the per-run working copy
     (`apps/worker/src/workspace.ts`, untrusted-path rules), the workspace tools
     (`WORKSPACE_TOOLS` in `packages/agent-runtime/src/tools.ts`) and the container sandbox
     (`apps/worker/src/sandbox.ts`, no network, resource limits). A harness that drives its own
     loop must run inside this sandbox against this workspace, never on the worker host, and its
     file changes must flow through the same review, pull-request and approval gates as the
     built-in loop.
3. **Acceptance for unblocking**: a harness binary and licence available to CI, an adapter with
   integration tests that execute the real tool in the sandbox (success, tool failure, timeout,
   malformed output), recorded adapter identity and cost, and an update of this ADR and the
   RUN-007 traceability row.

## Consequences

- RUN-007 remains partly blocked; the traceability matrix says so with this ADR as the record.
- Nothing in the product claims CLI-harness support.

## Alternatives considered

- **A generic "run any CLI" adapter**: would execute arbitrary binaries with model-chosen input,
  bypass the tool catalogue and its risk levels, and still be unverifiable against any real
  harness. Refused.
- **Recorded fixtures of a harness's output**: tests would pass against invented behaviour, which
  is fake verification. Refused.
