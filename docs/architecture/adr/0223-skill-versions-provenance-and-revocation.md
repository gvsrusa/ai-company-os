# ADR-0223: Versioned skills — provenance, activation and revocation

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 06 "Install, activate and revoke one versioned skill"
  (`docs/design/cowork/BATCH3.md`, `docs/design/cowork/DECISIONS.md` §2–3,
  `docs/design/cowork/PLAN-ADDENDUM.md`), decided under the founder's delegation.

## Context

Founders want reusable instructions ("skills") that an employee is given for its runs: the
platform's built-ins, ones the company writes, and third-party packages. A skill is text that
steers a model, so it is a supply-chain input. It must be identified exactly (version and digest),
reviewed by someone with authority before company use, never widen what an employee may do, and
stop at once when revoked — including for a run already in flight. Every run must say afterwards
exactly which skills it was given.

## Decision

1. **Package format `aicos.skill/v1`.** A manifest (`key`, `name`, semver `version`,
   `description`, `publisher{kind,name}`, `source{kind,ref}`, `requiredTools`, `inputs`, `outputs`,
   `compatibility.runtime = aicos-agent-runtime/1`, `files[{path,kind,digest,bytes}]`) plus the
   file bytes. File kinds are `instructions` (exactly one) and `data`; an `executable` entry is
   refused because executing package code needs a separately qualified worker path (slices 12/23).
   At most 16 files, 32 KiB per file, 64 KiB per package (413 `payload_too_large`). Each file's
   digest is `sha256` of its UTF-8 bytes; the package digest is `sha256` of the canonical manifest
   JSON (keys sorted, no whitespace), identical in Rust and `canonicalSkillJson`. Bytes that do not
   match the manifest fail verification: 409 `skill_digest_mismatch`, nothing written.
2. **Sources and publishers are bound.** `builtin` ⇔ publisher `platform` (the bytes live in API
   code, not tenant data); `company` ⇔ `company`; `thirdParty` ⇔ `thirdParty` with a `ref`.
3. **Immutable versions, reviewed installation** (migration 0204). `skill_versions` rows are
   immutable; `(company, key, version)` names one digest forever (other bytes: 409). An author with
   `run.start` (owner, admin, member) imports a **private draft** visible to them and to
   owners/admins. An owner/admin (`agent.manage`) **approves** the exact digest they previewed
   (`skill_approvals`), which pins it as installation revision N+1 (`skill_installations`, one per
   key). The author of a draft cannot approve it. Install and approve are bound to the reviewed
   `packageDigest` and `priorRevision` (409 / 412 on change); install takes `Idempotency-Key`.
4. **Assignment grants no tools.** Owners/admins assign an installed skill to an employee
   (`skill_assignments`, If-Match revision). The effective skills of a run are the assigned keys'
   active installed versions, excluding a skill when it is revoked, excluded for the task
   (`skill_task_exclusions`, any author), or when the run's effective tools lack one it requires
   (`missingTools`). Effective tools are computed exactly as before; skills never change them.
5. **Receipts.** When the API creates a run, one immutable `skill_run_receipts` row per assigned
   skill records version id, version, digest, installation revision, and active/excluded with its
   reason. `GET /v1/runs/{runId}/skills` returns them, with a later revocation or task exclusion
   noted (`revokedSince`, `excludedSince`). Review runs are given no skills.
6. **Injection.** Workers read the run's active skills only through
   `auth.run_skill_instructions()` (SECURITY DEFINER, granted to `aicos_worker`), which returns each
   instructions file wrapped in `<skill key version digest>` and appends it to the system prompt
   (TS and Rust workers alike).
7. **Revocation and exclusion fence the next effect.** Revoking (owner/admin; only the installed
   active version) or excluding takes an exclusive transaction advisory lock per tenant; a trigger
   on `run_effect_authorizations` and run `model_spend_reservations` takes it shared and refuses
   the insert (`run_effect_refused: skill_revoked|skill_excluded`) when the run was given a skill
   that is now revoked or excluded for its task. The run fails at its next model call or tool
   effect rather than continuing without the instructions it started with. A revoked version can
   never be active again (409 `skill_revoked`).
8. **RLS.** All seven tables ENABLE+FORCE RLS on `auth.current_tenant_id()` and
   `auth.is_active_member()`, composite tenant foreign keys, column-level grants to `app_runtime`,
   nothing to `aicos_worker` except the definer function.

## Consequences

- A company can see, for any past run, exactly which skill bytes steered it.
- Revoking is immediate for running work, at the cost of failing those runs.
- Built-in content ships with the API; changing it is a new version and needs another review.
- Plan drafts (planner runs) do not yet record skill receipts; `resolve` is exported for that.
- Executable skills remain out of scope until a qualified worker path exists.
