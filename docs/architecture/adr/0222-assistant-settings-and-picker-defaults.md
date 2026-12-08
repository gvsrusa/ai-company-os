# ADR-0222: Installed assistant settings, duplicates and picker defaults

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 05b "Manage an installed assistant and its picker defaults"
  (`docs/design/cowork/BATCH3.md`, `docs/design/cowork/DECISIONS.md` §2–3,
  `docs/design/cowork/PLAN-ADDENDUM.md`), decided under the founder's delegation.

## Context

Slice 05 (ADR-0218) hires one role into a company as an ordinary employee. Founders then need to
manage those installed assistants the way an assistant picker expects: give one a recognisable
avatar or emoji, hide it from new selections without losing its in-flight work, put the useful
ones first, write a few prompt suggestions, copy one into an independently editable variant, and
have the composer remember _their_ preferred model, permission mode and reasoning level for an
employee in a destination. None of that may widen access: a copy must not inherit tool grants,
MCP grants, folder grants, approvals or budget authority, and a remembered choice must never be
used when it is no longer within the person's current authority.

## Decision

1. **The employee stays the assistant.** An installed assistant is an `agents` row. Active/paused
   eligibility is the employee's existing `status` and `version`; pausing removes it from new
   selections (the composer and the planner eligibility already require `active`) while its
   in-flight work stays on the roster.
2. **Shared settings** (`assistant_settings`, migration 0203): approved avatar
   (`initials|chip|spark|eye`) or one emoji (non-ASCII, ≤ 8 code points), up to 6 suggestions of
   1–500 characters, a picker position and a settings `revision`. `GET /v1/agents/{agentId}/
assistant-settings` and `GET /v1/companies/{companyId}/assistant-settings` under `run.read`
   (every company reader). `PATCH /v1/agents/{agentId}/assistant-settings` under `agent.manage`
   with `If-Match` on the settings revision (`"0"` before the first save); `enabled` changes the
   employee's status in the same transaction. Re-enabling requires at least one of the employee's
   routes to be allowed by the company's current execution policy. Retired employees are
   read-only. A suggestion is text: it opens as an editable draft and runs nothing.
3. **Order** (`assistant_orders`): one order revision per company.
   `PUT /v1/companies/{companyId}/assistant-order` (`agent.manage`) carries the revision it was
   made against and the complete list of non-retired employees; a stale revision or a changed
   set is `412` and nothing moves. Reorder and duplicate both take the company's order lock and
   bump the revision. Existing employees are placed deterministically by the migration (creation
   time, then id); later employees follow, oldest first, until the next saved order.
4. **Duplicate** (`POST /v1/agents/{agentId}/duplicates`, `agent.manage`, `Idempotency-Key`
   required): the body names the reviewed source revision (employee version and settings
   revision), a fresh slug and a name. A changed source is `412`; a taken slug is `409`. The copy
   receives the source's role title, instructions, model routes and presentation, and starts
   `paused` with **no tools**, no worker pool, no design role, no department or manager, and no
   MCP grant, folder grant, approval or budget authority (those live in other tables keyed by
   employee and are not copied). It never reuses the template's unique blueprint key; an
   immutable `assistant_lineage` edge records the source employee, its version, settings
   revision, instructions digest and template lineage, checked by trigger against the source's
   actual revision. A retry with the same key replays the same receipt.
5. **Picker defaults** (`assistant_picker_defaults`): per person, company, employee and
   destination (the company, or one of its projects; `NULLS NOT DISTINCT`). Each of model,
   permission mode (`ask|autoReadOnly`) and reasoning (`low|medium|high`) is `fixed` with a value
   or `lastUsed`. Rows are visible and writable only to their person (RLS on
   `auth.current_user_id()`). `GET/PUT /v1/companies/{companyId}/assistant-defaults` (`run.read`
   / `run.start`, revision-checked) return **resolved** defaults: each field is `ready` with its
   value and source, `needsReview` with a field-specific reason (route no longer on the employee,
   not allowed by the current policy, no allowed route), or `unavailable` when the capability is
   unknown. Reasoning and permission capabilities are unknown until slice 08 qualifies routes, so
   they resolve `unavailable` and are never sent. The absence of a row is the safe default:
   last-used model (falling back to the employee's first allowed route), ask before each tool
   use, last-used reasoning.
6. **The resolver is exported** for the integrator: Rust `assistant_settings::resolve` (pure, over
   person, destination, employee and current policy/capability facts) plus
   `assistant_settings::record_use`, which records last-used values and must only be called in
   the transaction of an authorized use that succeeded; and the identical TypeScript
   `resolvePickerDefaults` in `@aicos/contracts` for the composer to revalidate at submission.

## Consequences

- Assistant management never changes access, budget or approvals; the only status change is the
  existing active/paused transition, version-bumped as before.
- A remembered choice outside current authority produces a reviewable reason before dispatch,
  rather than being silently replaced or sent.
- `record_use` is called (2026-12-08) in the committing transaction of a person's direct run start
  (`POST /v1/tasks/{taskId}/runs`) and of a Cowork plan draft (composer prompt), recording only
  the model the use applied (the run's or planner's first route) for that person, employee and
  project; permission and reasoning are not applied by either, so they are left unchanged.
  Previews, refusals and idempotent replays record nothing. Automatic starts (authorized intents,
  plan launches, mandates, routines) are not a person's picker choice and record nothing. The
  composer mounts the selected employee's prompt suggestions as editable draft text.
- The older `PATCH /v1/agents/{agentId}` can still change status without the route check; that
  path predates this ADR and is unchanged.
