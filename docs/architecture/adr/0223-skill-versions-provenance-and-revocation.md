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

## Addendum — package intake and batch revocation (Cowork 06b, 2026-12-08)

Source: `docs/design/cowork/BATCH4.md` §06b; migration 0209.

1. **Intake sources and ceilings.** `POST /v1/companies/{id}/skill-intakes` (members who direct
   work, Idempotency-Key) accepts a picked folder, a parent folder of several packages, a ZIP or
   one SKILL.md. Before any candidate is evaluated the whole input is bounded — 512 KiB received,
   2 MiB declared and actual expansion, 256 entries, 6 path segments, 600-byte paths, 16
   candidates, 2 s — so a rejected sibling costs no more than an accepted one (413
   `payload_too_large`, nothing stored). ZIPs are read in memory from the central directory;
   encrypted, ZIP64, multi-disk and non-stored/deflate entries are refused (400).
2. **One result per candidate.** A candidate is a folder whose root holds `SKILL.md`. Links,
   special files, traversal, case-folded duplicate paths, program files (mode bit, program
   extension, `#!` or a binary magic), non-UTF-8 text and 06's package limits reject that
   candidate with content-free issues; a `..` that escapes before naming any candidate refuses the
   whole upload. Loose files beside parent packages are listed as ignored.
3. **Normalization and review.** SKILL.md front matter (`name`, `description`, optional `key`,
   `version` — default 1.0.0 — and `required-tools`) is the derived metadata; the publisher and
   source reference are the uploader's claim (company, or third party with a reference suffixed by
   the candidate folder). Accepted candidates become `aicos.skill/v1` with exact file bytes and pass
   the same manifest verifier as a pasted package. Installing requires an explicit selection of
   item, reviewed digest and reviewed installation revision (`.../installations`); the staged
   package is verified again, then the 0204 flow applies unchanged (owner/admin pins, other members
   record a private draft that another owner/admin approves). One selection per item, one version
   per key per confirmation, keys locked in order.
4. **Retention.** Raw uploads are never stored. Rejected candidates keep only issues. The staged
   package of every item is removed once its intake is 24 h old: `skill_intake_dispose()` runs for
   the tenant before every intake read/write and `skill_intake_purge()` is an owner-run maintenance
   purge for all tenants (operated at least daily). A disposed candidate cannot be installed.
5. **Used by and exact files.** `GET .../skills/{key}/used-by` lists visible assignments, recent
   run receipts (in flight marked) and plan-draft receipts; `GET .../skill-versions/{id}/files?path=`
   returns one file exactly as digested. Both read under the caller's row security.
6. **Batch revocation.** Owners/admins preview a set of installed active versions
   (`skill-revocation-previews`): assignments, queued/running runs and planning drafts affected,
   with an impact digest over versions+installation revisions, assignment revisions, run ids and
   draft ids. Confirming (`skill-revocation-batches`, Idempotency-Key) takes the activation lock
   and every key lock in key order, recomputes the impact and revokes all or nothing (412 when it
   changed). The content-free `skill_revocation_batches` row records versions, digests, new
   revisions, impact digest and counts.
7. **Plan-draft receipts.** `skill_plan_receipts` (immutable, bound to the draft's own planning
   run and planner while it is a draft or generating) record what a planning run was given;
   `record_plan` writes them and `GET /v1/plan-drafts/{id}/skills` reads them (empty for older
   drafts: "None recorded"). A trigger on `model_spend_reservations` with a plan draft calls
   `skill_planning_fence`, refusing the next planning model call once a pinned version is revoked
   (both planner paths reserve spend). `auth.plan_skill_instructions()` serves the active pinned
   instructions to the planning worker. Integrated (2026-12-08): plan create and retry call
   `record_plan` in the draft/dispatch transaction against the planner's effective tools
   (`agent_tools`), so a retry is a new draft resolved under current authority and an idempotent
   replay returns the original draft and receipts; both workers (Rust `planning_activities::plan`
   and TypeScript `generatePlanDraft`) read `auth.plan_skill_instructions()` and close the system
   message with it, which feeds the hosted and private-pool planner paths alike. Plan preview does
   not yet list the skills a draft would pin.

## Addendum — drafting from selected conversation history (Cowork 06c, 2026-12-08)

Source: `docs/design/cowork/BATCH6.md` §06c; migration 0234.

1. **Selection is resolved server-side.** `POST /v1/cowork-sessions/{id}/skill-drafts/preview`
   (members who direct work) takes a mode (`new` | `revise`), a skill key and 1–20 message IDs,
   each with sorted, non-overlapping redaction ranges in UTF-16 code units. Messages are read
   under the caller's own row security (0208/0214); another session's, another tenant's or an
   unreadable message is the same validation issue, and an unreadable session is 404. A
   redaction that splits a character or overruns the message is refused.
2. **Only selected, redacted text is used.** The draft's instructions file is seeded by a
   deterministic template with the redacted passages in conversation order (a revision appends
   them to the installed instructions file). No model, registry or other outbound call receives
   history. The preview returns each passage before and after redaction, the seeded files, the
   per-file diff against the installed version and a selection digest over session, mode, key,
   base version/digest and every message's content digest and redactions.
3. **Author-private drafts.** `POST /v1/cowork-sessions/{id}/skill-drafts` (Idempotency-Key)
   stores the draft only when the recomputed selection digest equals the previewed one (412
   otherwise). `skill_chat_drafts`, `skill_chat_draft_sources` and `skill_chat_draft_revisions`
   are visible to their author only. Sources store message references, content digests and
   ranges, never text; excerpts are re-resolved on every read and cleared once the author can
   no longer read the message. `GET/PATCH /v1/companies/{id}/skill-drafts/{draftId}` read and
   edit name, description, version, required tools and the file set against the draft revision
   (412 when stale); paths are normalized (`./` stripped) and anything the 0204 verifier refuses
   (absolute, `..`, `\`, empty segments, case-folded duplicates) is a 400.
4. **Submit freezes one digest; approval stays separate.** `POST …/{draftId}/submit`
   (Idempotency-Key) binds the draft revision and candidate digest, rechecks that every source
   message is still readable (409 otherwise) and that the installed version is still the base
   (412: a concurrent base change requires a fresh diff), then inserts an unapproved company
   `skill_versions` row — never pinned, even for an owner/admin — and an immutable, content-free
   `skill_chat_draft_submissions` row (message IDs, sequences, content digests, ranges, base). The
   submission survives the session's purge; the draft, its sources and revisions go with it.
   Approval is the existing `…/skills/{key}/approvals` (`agent.manage`, exact digest and
   installation revision); activation and assignment are unchanged and nothing is assigned.
