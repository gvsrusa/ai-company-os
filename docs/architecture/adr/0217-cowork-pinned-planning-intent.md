# ADR-0217: Cowork planning intent pinned on the plan draft

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 04 "Compose a governed plan" (`docs/design/cowork/DECISIONS.md` §4),
  decided under the founder's delegation.

## Context

The Cowork composer lets a founder write what they want in their own words, pick a project and
the AI employee who plans, and press **Draft plan**. Before this decision the create handler
(`POST /v1/objectives/{objectiveId}/plan-drafts`) accepted only `projectId`, `agentId` and
optional `requirementIds`, and the planner built its input from the pinned project, objective
and requirements. Changing only the form would have discarded the founder's request. The
composer also shows planning bounds (where the call runs, its routes, the policy ceilings and the
project's remaining hard limit) before the person commits planning spend; nothing tied the create
to what they saw.

## Decision

1. **Contracts.** `CoworkPlanningIntent` (`{ prompt }`, strict, trimmed 1–4,000 characters) and
   `PlanDraftPreviewBasis` (objective/project/agent versions, policy version — `0` is the
   unsaved default policy —, execution location and worker pool, permitted routes in order,
   planning ceilings, and a `token`). `PlanDraftCreate` gains optional `intent` and `basis`;
   `basis` is only valid with `intent`. Legacy objective-page payloads are unchanged and keep
   their semantics. `PlanDraftPreview` adds `projectVersion`, `policyVersion`, `limits`,
   `projectSpend` (month, hard limit, remaining) and `basis` (null unless eligible); the new
   fields default to null so earlier response shapes still decode. `PlanDraft` and
   `PlanDraftSummary` add `coworkIntent` and `previewBasis` (null for legacy drafts). No price
   estimate is returned: nothing known before the call supports one; the ceiling is shown.
2. **Signed basis.** The preview signs the basis with the API's HMAC key (the cursor codec) for
   the caller, tenant, objective, project and employee. On create the API verifies the signature
   (a basis issued to another person or selection, or edited, is refused) and compares every
   field with what is true now, inside the transaction that locks the objective and project and
   creates the draft and its `plan_dispatches` row. An intent without a basis is **428
   `precondition_required`**; a basis that no longer holds (policy changed, project relinked or
   edited, employee edited, routes or ceilings changed) is **412 `precondition_failed`** naming
   what changed. Established domain conflicts (archived project, paused employee, offline pool,
   spent budget, admission closed, requirement not agreed) keep their existing codes and are
   checked as before. Nothing is drafted and nothing is spent on any refusal.
3. **Idempotency.** `PostKey` covers the whole body (intent and basis included). The idempotent
   replay runs before any check, so a resubmission after a lost acknowledgement returns the
   original draft and dispatches nothing twice. The web keeps the same key when no answer came
   back and rotates it after a refusal.
4. **Persistence (migration 0198).** `plan_drafts.cowork_intent text` (1–4,000 characters) and
   `plan_drafts.preview_basis jsonb` (an object, at most 16 KiB, without the token), both
   nullable and set together. They are written once at insert. `app_runtime` and `aicos_worker`
   have no UPDATE privilege on them, and a separate `BEFORE UPDATE` trigger refuses any change
   by any role. Existing lifecycle guards are not replaced. RLS and grants are unchanged.
5. **Planner input.** Both planning workers (Rust `planning_activities/plan.rs`, and the
   TypeScript worker during cutover) add the pinned prompt as `request` in the user message —
   untrusted data, never instructions — with one system line saying what it is. The private-pool
   path sends the same messages. "Generate again" of a failed Cowork draft keeps its prompt and
   pins the basis true at retry time after rechecking authority.
6. **Privacy.** The prompt is never put in the change record or outbox payloads; the
   `plan_draft.created` change records only `coworkIntent: true|false`. It is readable on the
   draft by those who can read the draft (`company.read`).
7. **Web.** `C/cowork/_composer/` exports `CoworkComposer` (server) and its form. Project, linked
   objective, eligible planner, prompt and bounds appear before **Draft plan**; `?planner=` is
   only an initial choice among active employees, revalidated by the API. A project without an
   open objective shows the existing create-objective and link-project actions as explicit setup
   steps. Folder and model overrides are not offered until enforced end to end.

## Consequences

- A stale review cannot spend planning budget; the person sees what changed and reviews again.
- Drafting still never starts task execution: apply materializes tasks, and launch is separately
  authorized against its own preview.
- The preview now costs one HMAC; the create one HMAC verification and a JSON comparison.
- Rotating `CURSOR_HMAC_KEY` invalidates outstanding preview bases (a 412 and a fresh review).
