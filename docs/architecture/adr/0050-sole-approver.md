# ADR-0050: Sole approver for one-person organizations

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, web
- **Requirements:** ORG-005, OPS-003, NFR-002; amends ADR-0033 §4 (separation of duties)
- **Decision maker:** founder (chose option 1 of three on 2026-11-28)

## Context

ADR-0033 makes separation of duties absolute: a requester never decides their own approval
request, and the person who started an agent run never decides the request that run raised. The
API and a `BEFORE INSERT` trigger on `approval_decisions` both enforce it. ADR-0038 always gates
production promotion.

The first customer segment is technical solo founders (PRD). In an organization with one person,
production can therefore never be promoted, and a pull-request merge an agent asks for can never
be approved. The 2026-11-28 UX audit found this as a dead end ("No one else in this organization
can approve this yet").

Options considered:

1. **Sole approver** (chosen): a company may let the requester decide while nobody else could.
2. **Let owners un-gate production:** removes the record of a deliberate decision, and the gate
   stays off after a second person joins.
3. **Keep the rule and explain it at onboarding:** leaves the target user unable to ship.

## Decision

1. **Opt-in per company and action.** `approval_policies.allow_sole_approver` (default `false`;
   `ApprovalPolicy.allowSoleApprover`). An owner or admin sets it with the rest of the policy
   (the existing `policy.manage` permission and If-Match rules apply). Blueprints neither
   capture nor change it.
2. **Only while nobody else could decide.** A self-decision (requester, or starter of the
   requesting run) is allowed only when the company's current policy for the action allows it
   **and** no other active member holds the policy's approver role or higher. The moment a second
   eligible person is active, the ordinary rule applies again; nothing needs to be switched off.
3. **The decider must still hold the approver role.** A member below the role gets nothing.
4. **Recorded, never silent.** The decision row carries `sole_approver = true`
   (`ApprovalDecision.soleApprover`); the `approval_request.approved` / `.rejected` audit event
   carries `soleApprover: true`; the request page says "approved as the sole approver".
5. **Enforced twice, as before.** The API checks it (`ApprovalsService.decide`,
   `otherApprovers`), and the separation-of-duties trigger re-checks the policy flag and the
   member count. The trigger also refuses `sole_approver = true` on anyone else's decision, so
   the flag cannot be used to label an ordinary approval.
6. **Read side.** `ApprovalRequest.canDecide` is true for such a request and
   `decideAsSoleApprover` tells the client why, so the page shows the exception before the
   decision, not after.

Expiry, re-approval after a policy change, target binding, execution rules and the required
number of approvals are unchanged. With `requiredApprovals > 1` a sole approver alone still cannot
approve, by design.

## Consequences

- A solo founder can promote to production and approve agent-requested merges, with an audit
  trail that shows each time the exception was used.
- Separation of duties is now conditional. The condition (no other eligible active member) is
  evaluated at decision time; an approval given alone stays valid if someone joins before
  execution, as with any approval.
- Inviting an admin restores four-eyes approval automatically.

## Tests

- `tests/integration/approvals.api.test.ts` "sole approver (ADR-0050)": refused with the policy
  off; refused with the policy on while another admin is active; allowed and recorded (decision
  row and audit event) when alone; never for a member below the approver role; the trigger
  refuses the flag on another person's decision, without the policy, without the flag, and while
  another approver is active.
- Migration `0042_sole_approver`.
