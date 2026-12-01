# ADR-0208: Waking a mandate's work once its reviews report findings

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0201, ADR-0206
- **Source:** tasks/todo.md R3 and 5a (durable wait and wake), W2 (decision)

## Decision

1. **The wait is data, not a sleeping process.** While reviews run, the implementing run has ended
   and holds no execution slot; the open state lives in `run_handoffs` and the task stays in
   review. Restarts and duplicate deliveries change nothing because every step is a claimed row.
2. **Wake.** With the new permitted operation `address_findings` (migration 0191; it requires
   `request_review`), `auth.claim_mandate_wakes` creates one `run_wakes` row per implementing
   parent once every started review has ended and at least one reported findings (UNIQUE per
   parent). The handoff job settles it under the tenant's service principal: it rechecks current
   authority (mandate active and unexpired, sponsor active, company and fleet open, task still in
   review), moves the task back to ready with a transition whose actor is the reviewer agent and
   whose note lists the findings, and starts one follow-up implementing run under the mandate,
   capped at what is left of the implementer's budget (budget − review share − cost already
   spent). The run brief says the feedback came from an independent AI reviewer, not a person.
   Refusals are recorded with their reason.
3. **At most two implementing runs per mandate** (the original and one follow-up).
4. **W2 decision.** The W1 baseline (ADR-0196) shows the private-job wait is dominated by pickup
   time, with completion-observation lag of about 0.1–0.35 s; removing the 500 ms polling would not
   change the measured bottleneck, so polling stays. Revisit with R4 burst measurements.

## Not yet

Waking on human answers or tool callbacks (only review results wake today), holding the budget of
an uncertain paid call across the wait, and burst measurements at 1,000 parked objectives (R4).
