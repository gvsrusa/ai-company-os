# ADR-0218: Selective role hire and its lineage receipt

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 05 "Preview and hire one role" (`docs/design/cowork/BATCH2.md`,
  `docs/design/cowork/DECISIONS.md` §2–3), decided under the founder's delegation.

## Context

Blueprints (ADR-0042, ADR-0154) install a whole captured company: departments, every AI employee
role, policies and project templates, with a confirmed plan digest. A founder who wants one more
employee had two options: apply a whole blueprint (siblings, departments and policies come with
it) or retype a role by hand on AI employees and lose its template revision. Cowork needs a
role gallery: pick one role of a real, versioned template, see exactly what it would do in this
company, hire it, and be able to tell later which template revision an employee came from and who
hired it.

## Decision

1. **Preview.** `GET /v1/companies/{companyId}/role-hire-preview?versionId=&roleKey=` under
   `company.read` (owner, admin, member, auditor). It reads one `BlueprintAgent` of a
   tenant-visible version and reports: instructions and their digest; each declared relationship
   (department, manager) either `resolved` to an existing destination record (a department by the
   same template key, else the same slug; a non-retired manager by the same template key) or
   `omitted`; requested tools and routes split into `effective` and `denied` by the destination's
   execution policy (version `0` is the unsaved default), and whether its route can plan at all;
   conflicts (`slug_taken` by an unrelated employee, `key_other_revision`, `retired` lineage); a
   disposition `ready`, `alreadyInstalled` or `blocked`; `canHire`; `qualification:
not_qualified`; and, when ready, a basis (version, key, source digest, policy version, resolved
   department and manager ids) sealed with the cursor codec for the caller, tenant, destination,
   version and key.
2. **Hire.** `POST /v1/companies/{companyId}/role-hires` with `Idempotency-Key`, under
   `blueprint.manage` **and** `agent.manage` (owner, admin). The basis signature is checked before
   anything is read; a forged, edited, other-actor, other-company or other-role basis is `412`.
   Then, under the same advisory lock a full apply takes (`blueprint-apply:{company}`), the
   assessment is recomputed with the related rows `FOR SHARE`. An exact lineage (same version and
   key, not retired) returns the existing employee as `alreadyInstalled` (`200`), with its receipt
   or, for a full-apply employee, `origin: blueprintApply` and no receipt. A conflict is `409
conflict`. A changed policy version, department or manager is `412` naming what changed. Every
   omitted relationship must be listed in `confirmOmitted` (else `400`). Otherwise one `agents`
   row (lineage in `blueprint_version_id`/`blueprint_key`, as ADR-0042) and one `role_hires`
   receipt are inserted in one transaction with `agent.created` and `role.hired` audits, `201`.
   The same idempotency key replays the stored response after re-checking the caller's role and
   membership. Nothing else is written: no department, sibling, connection, credential, approval
   rule, policy or budget.
3. **Receipt (migration 0199).** `role_hires(id, tenant_id, company_id, agent_id,
blueprint_version_id, role_key, source_digest, basis_digest, hired_by, created_at)`, unique per
   destination/version/key and per destination employee; composite FKs to the destination
   employee, the tenant's blueprint version and the hiring membership. A `BEFORE INSERT` trigger
   refuses a receipt whose agent lineage or version digest does not match. Immutable
   (`immutable_row`, no UPDATE/DELETE grant). ENABLE + FORCE RLS: tenant-and-active-member reads;
   inserts only as the caller, as an active owner or admin. `aicos_worker` has no privilege.
4. **Contracts.** `packages/contracts/src/role-hire.ts`: `RoleHirePreviewQuery`, `RoleHireBasis`,
   `RoleHirePreview`, `RoleHireCreate`, `RoleHireReceipt` (strict), reusing `BlueprintAgent`,
   `BlueprintKey` and `Agent`. Format-1 blueprints declare built-in tools and routes only, so no
   skill or sample-output claim is made.
5. **Web.** `C/agents/gallery`: a role list from each blueprint's latest revision (search by
   name, tool, route or source; filter by source), the chosen role's record beside the list
   (Panes), its preview, and a "Hire role…" sheet that sends the signed basis and the confirmed
   omissions. Custom roles stay on AI employees (`POST /v1/companies/{id}/agents`); Blueprints and
   AI employees link to the gallery.

## Consequences

- An employee's template revision is visible from its lineage, and who hired it from the receipt.
  An employee created by a full apply has lineage and no receipt.
- Concurrent hires and applies of one company serialize; a custom employee created outside the
  lock that takes the slug in between makes the hire a `409` through the unique index.
- A hired role may be unable to plan or run under the destination policy; the preview says so,
  and Cowork 04 assesses actual eligibility. No role is shown as qualified on a workload.
- Relationships never pull other records in: hiring the reviewer does not hire its manager.

## Alternatives rejected

- **A dry-run apply filtered to one agent.** The apply plan binds every item of the version and
  would create departments; one role needs its own, narrower basis.
- **Free-form overrides (name, routes, limits) in the hire.** They would make the receipt describe
  something the template did not; edits belong to the existing employee editor after the hire.
