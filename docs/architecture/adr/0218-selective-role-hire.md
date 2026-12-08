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

## Addendum (2026-12-08): qualified role revisions and the gallery count (Cowork 23f)

**Source:** `docs/design/cowork/BATCH7.md` §23f. No migration; reuses ADR-0218, ADR-0223 and
ADR-0238.

- **Catalog.** `docs/design/cowork/manifests/roles.json` reconciles the 21 canonical roles of the
  upstream assistant definitions, pinned by commit and SHA-256
  (`iOfficeAI/AionCore` `crates/aionui-app/assets/builtin-assistants/assistants.json` at
  `3e30b02e`, manifest version 1.0.0), against the audited AionUi v2.2.2 baseline. Each role
  names its upstream rule digest and skills, a company workload (task, criterion, accepted
  output), the operations it needs from `tools-formats.json` and
  `providers-harnesses-channels.json`, its invalidators, and an optional local binding (blueprint
  role key, rules digest, required skill digests). `role-evidence.json` is the release-evidence
  index. The four files are compiled into the API; a release serves exactly what was reviewed.
  Development and test may substitute fixtures through `AICOS_ROLE_MANIFEST_DIR`; production
  ignores it.
- **Revision.** A role revision is the SHA-256 of the canonical JSON of its id, the source commit
  and digest, the upstream rule digest, and the local role key, rules digest and skill digests.
  Evidence names the revision it exercised; any change makes a new revision with no evidence.
- **Qualified** means: a local binding exists, every required operation is qualified, and the
  latest evidence for that exact revision passed with a passing (or not required) independent
  check. A later failure supersedes an earlier pass; on the same day a failure wins.
- **Installable here** means: a blueprint revision visible to the caller holds the bound role key
  with the bound rules (duplicate captures resolve to the one this company already holds, else the
  newest), the role-hire preview is not blocked, the execution policy allows a route and every
  requested tool, and each required skill revision is active in the company. `installed` is the
  same with the lineage already hired. **Available** is qualified and installable/installed;
  `canHire` adds the caller's authority. The totals count each canonical role once.
- `GET /v1/companies/{company_id}/role-qualifications` (company.read, read-only) returns this
  projection. Evidence records (task, run, production job, reader receipt) are named only when
  they belong to the company being viewed; otherwise the summary says they were withheld. Hiring
  stays with the signed preview and `POST …/role-hires`.
- The shipped catalog pins no local binding and records no evidence: no workload was exercised on
  this host. The gallery therefore shows 0 of 21 available, with each role's precise blocker.
