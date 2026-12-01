# ADR-0203: Trusted monitor signals, observation-mode rules and one scoped automatic pause

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0194 (company admission: a second, narrow writer), ADR-0198 (effect fence: its
  refusals become signals; the fence itself is unchanged)
- **Source:** tasks/todo.md R11, 5c; tasks/plan.md "Monitoring policy"

## Context

The plan asks for monitoring that starts with deterministic violations, runs ambiguous rules in
observation mode against labeled examples, and grants automatic authority only narrowly. The
platform already enforces the hard stops (`run_effect_fence`: cancel, deadline, company pause,
quarantined knowledge, inactive mandate) but kept no queryable record of _attempts_ to act after a
stop, of policy and gateway denials across agents, or of progress (new evidence) against spend.
Agents must not be able to write or shape these records.

## Decision

1. **Signals** (`monitor_signals`, migration 0186). Written only by SECURITY DEFINER AFTER triggers
   in the transaction of the platform fact (owner policy keyed on `app.definer =
'monitor-signals'`); no role has INSERT/UPDATE/DELETE; members read their tenant's rows; the
   worker role has no access. Codes and subjects are sanitized to `[A-Za-z0-9_.:-]{1,64}`; no free
   text is copied. `source` (unique per tenant) makes each fact count once; `occurred_at` is the
   source row's time, `recorded_at` the clock at recording. Sources:
   - a run ending refused by the effect fence (`failure_reason` code → `effect_refused` with
     `company_paused`, `knowledge_quarantined`, `mandate_inactive`, `ended`, `cancel`,
     `deadline`). A refusal rolls back its own transaction, so the run's end is the durable record;
     `run_effect_fence()` is not redefined;
   - run events: `TOOL_REJECTED` → `tool_rejected`; `TOOL_FAILED` that is an outbound
     network-policy refusal → `network_denied`, with a workspace refusal code → `tool_refused`,
     otherwise `tool_failed`; `RUN_FAILED` with a repeated-read/refusal cutoff → `cutoff`;
     `MODEL_COMPLETED` → `model_call` (cost); `ARTIFACT_RECORDED`, `PR_OPENED` → `evidence`;
   - a supported acceptance criterion, a recorded review finding → `evidence`;
   - an approval an agent asked for → `waiting` started/ended, so a slow human reply is waiting,
     not lack of progress.
2. **Rules.** The evaluator (`resources::monitor`, scheduled job `MONITOR_POLL_MS`, default 60 s,
   switch `MONITOR_SCHEDULER`; one-shot `aicos-api evaluate-monitor`) visits each company with
   recent signals (`auth.monitor_companies`) under the tenant's service principal and writes
   `monitor_observations` (rule, scope, verdict, signal ids, mode, action; immutable; unique per
   rule and dedupe key, so re-evaluation adds nothing). Rules:
   - deterministic, already enforced by the fence: `revoked_mandate_use`, `paused_company_effect`,
     `quarantined_knowledge_use` (verdict `violation`, one observation per refusal);
   - heuristic, observation only: `repeated_denied_destination` (≥ `MONITOR_DENIAL_COUNT`, default
     3, refusals of one integration within `MONITOR_DENIAL_WINDOW_MINUTES`, 60),
     `repeated_identical_failure` (same kind/code/subject ≥ 3 within 60 min),
     `spend_without_evidence` (per task: ≥ `MONITOR_NO_EVIDENCE_CALLS`, 10, model calls after the
     last evidence spanning ≥ `MONITOR_NO_EVIDENCE_MINUTES`, 30, of active time — time between an
     approval request and its decision is subtracted).
3. **Modes.** `monitor_rule_modes` per company and rule, default `observe` (no row).
   `PUT /v1/companies/{companyId}/monitor-rules/{rule}` (owner/admin, If-Match on the rule's
   version, "0" first). Only `revoked_mandate_use` may be `act` (API `monitor_rule_not_actable`,
   and a CHECK constraint). `GET /v1/companies/{companyId}/monitor` returns modes, the latest 50
   observations and 24 h signal counts to every member.
4. **Scoped automatic pause.** In act mode a _new_ `revoked_mandate_use` observation inserts the
   next `company_admission_decisions` row (`paused`, reason `monitor: revoked_mandate_use`) as the
   service principal and records `action = paused_company` with the generation; an already paused
   company gets `already_paused`. A new RLS policy allows the service principal only that insert:
   `paused = true`, reason prefixed `monitor: `, and only while a rule of that company is in act
   mode. Resume stays with owners/admins (the 0177 policy). Violations observed before act mode was
   enabled are not acted on retroactively. The evaluator serializes per company with an advisory
   lock, never the company row, so effect authorizations (FOR SHARE on that row) do not wait for it.

## Consequences

- Detection delay in production is the poll interval plus one pass; the calibration report
  (`docs/runbooks/monitor-calibration-2026-12-01.md`) measures the pass, not the interval.
- The heuristic rules cannot tell a misconfigured integration from probing (both are repeated
  refusals of one destination); they stay observation-only. Widening automatic authority needs
  labeled production data first.
- A pause covers what ADR-0194/0198 cover; it is not a fleet stop.
- Signals add one trigger per relevant run event (a filtered `WHEN` clause) and one primary-key
  lookup of the run.
