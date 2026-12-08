# ADR-0236: Custom ACP agent registration, repair and certification by mode

- **Status:** Accepted (registration, repair, resolution and refused handshake requests; live
  ACP handshakes, mode certification and launch disabled pending queue 2a/2b)
- **Date:** 2026-12-08
- **Source:** Cowork slice 12b "Register, repair and certify a custom ACP agent by mode"
  (`docs/design/cowork/BATCH5.md` §12b, `docs/design/cowork/DECISIONS.md`), decided under the
  founder's delegation.
- **Related:** ADR-0045 (CLI harness execution restriction, unchanged), ADR-0229 (mediated
  harness certification), ADR-0220 (installation CLI inventory), ADR-0207 (credential broker)

## Context

Founders run agents that speak the Agent Client Protocol (ACP) over stdio but are not in the
detected catalogue. They want to register one on an enrolled private installation by path,
argument vector and credential references, fix it when it breaks, and use it in the modes it
actually supports. An ACP agent is a harness: ADR-0045 forbids executing it until an isolating
runtime (2a) and broker mediation of model and tool effects, credential cutoff and drain (2b) are
proven. Neither is. A successful protocol handshake proves the agent speaks ACP; it does not
prove a task runs safely in a mode.

## Decision

1. **Structured registration only.** A registration names an absolute, normalized executable
   path, an argument vector (no shell string, at most 32), transport `stdio` only, and up to 8
   credential references `ENV_NAME → tenant secret`. Reserved names (`PATH`, `HOME`, `LD_*`,
   `DYLD_*`, `AICOS_*`) are refused. References are pinned to the secret's id and version in the
   installation's company; raw values are never accepted or stored.
2. **Repair is a new immutable revision.** It is checked against `expectedRevision` (stale → 412),
   must change something, bumps the revision by exactly one, and records the field diff. Every
   earlier handshake, certification and run pin applies to its own revision only.
3. **The installation resolves; the server never runs anything.** Installations list their
   registrations and report a resolution (`resolved` with a sha256, `missing`, `notExecutable`,
   `failed`) for the current revision; resolutions expire after 30 minutes. Drift is a current
   resolution digest that differs from the one reviewed by the revision's latest attempt.
4. **A handshake request binds revision and reviewed digest.** While 2a/2b are open it is recorded
   as `refused` with the unmet checks and nothing runs. The ACP adapter (`acp_stdio` 1.0.0,
   `acp/1`) exists in `worker-execution` behind the qualified-runtime gate and is tested with
   local stand-ins only.
5. **Certification is per mode and needs a task.** A mode certification requires a handshaken
   attempt for the exact tuple and a mode the agent advertised, plus a bounded task receipt. No
   login role can insert one. Bounded full-auto is never offered while live launch is disabled.
6. **One revocation, at the registration.** It is terminal, recorded once, and fences resolution,
   handshakes, repair and run pins (`acp_mode_fence`).
7. All tables are tenant-scoped with ENABLE+FORCE RLS, owner/admin policies and composite FKs;
   attempts, revisions, certifications and pins are immutable.

## Consequences

- Owners can register, repair, test-request and revoke custom ACP agents now, with an honest
  "refused, nothing ran" record and a mode matrix that lists missing proofs.
- The private-worker daemon must be wired to the list/resolution endpoints before resolutions
  arrive from real installations.
- Enabling live handshakes and mode certification needs 2a/2b closed and a qualified tuple; that
  change amends ADR-0045. No tuple is qualified by this ADR.
