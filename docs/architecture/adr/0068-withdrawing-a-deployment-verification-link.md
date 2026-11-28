# ADR-0068: Withdrawing a deployment verification link

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Amends:** ADR-0064 (post-release verification)
- **Requirements:** LIF-009 (release trace), OPS-004 (signals), OPS-005 (change records),
  NFR-002 (tenant isolation)

## Context

ADR-0064 made verification links immutable: "a wrong link cannot be removed; it stays as
history." In practice people link the wrong incident or change record to a release (the fix
shipped in the next one, or the incident belongs to another environment). The wrong link then
keeps saying what the deployment is meant to fix, its change record's evidence stays citable, and
a check that cited that evidence keeps deciding the deployment's status. The web signal form also
had no way to say which environment a signal was observed in, so links could not be checked
against the deployment's environment for signals reported from the UI.

## Decision

1. **Signal environment from the web form.** The incidents page's "Report a signal" form has an
   `Environment observed in` select (development, staging, production) defaulting to
   `Not reported`. The server action sends `environment` only when one is chosen; "Not reported"
   omits it (NULL, ADR-0064: not "any"). The signal page shows the environment or "Not reported".
2. **Withdrawal is append-only (migration 0053).** `POST
/v1/deployments/:deploymentId/verification-links/:linkId/withdraw` `{reason}` (`signal.write`:
   owner, admin, member; auditors 403) inserts one row into
   `deployment_verification_link_withdrawals` (tenant, company, deployment, link, reason,
   withdrawn_by, created_at). Primary key `(tenant_id, link_id)`: a link is withdrawn once; a
   second withdrawal is 409 `conflict`. The link row never changes. A link of another deployment
   or another tenant is 404. The table has ENABLE+FORCE RLS (`auth.current_tenant_id()` and
   `auth.is_active_member()`), an insert-as-self policy (`withdrawn_by = auth.current_user_id()`),
   composite FKs to the link `(tenant_id, company_id, deployment_id, id)` and to the membership,
   SELECT/INSERT grants only and the `immutable_row` trigger. The withdrawal is audited
   (`deployment.verification_link_withdrawn`, event `DeploymentVerificationLinkWithdrawn`, with the
   checks it flagged).
3. **What a withdrawn link means.** It stays in `links` with `withdrawal {reason, withdrawnBy,
withdrawnAt}` and is shown as withdrawn history, not under "what this deployment is meant to
   fix". Its change record's evidence is not offered and is refused when cited by a new check
   (422 `verification_out_of_scope`, "that link was withdrawn"); the database evidence guard
   refuses it too. The same record cannot be linked to the deployment again (the existing unique
   link indexes; 409), so the history stays unambiguous. Withdrawn signal links stay out of the
   nearby-signals context. A signal link's withdrawal flags no check, since checks cite only
   change-record evidence.
4. **Flagged checks.** A check that cites evidence of a change record whose link to the same
   deployment is withdrawn carries `reliesOnWithdrawnLinkIds` (non-empty) and is shown "Relied on
   a withdrawn link" with a "Record a correction" action (the existing correction: a new check
   with `correctsId`). The check itself is unchanged history.
5. **Status.** As in ADR-0064, the uncorrected check with the latest observation (ties: the later
   record) is the deciding check. If the deciding check relied on a withdrawn link the status is
   `unknown` with a reason saying so, whatever its outcome — the evidence it rested on is no
   longer attributed to this deployment, and an older check does not take its place (it is older
   than what people observed last). Recording a correction of the flagged check clears it. The
   same rule applies on the trace and on the Portfolio release cells.
6. **Withdrawal vs. a concurrent citation.** Both take a transaction-scoped advisory lock keyed by
   the link id (`deployment_verification_link_lock`) before deciding: the withdrawal in a BEFORE
   INSERT trigger, the citation inside the evidence guard, which then re-reads withdrawals (READ
   COMMITTED: a new snapshot per statement). Whichever commits first wins: either the check is
   recorded and then flagged by the withdrawal, or the citation is refused with 422. There is
   never an unflagged check citing a withdrawn link.

## Consequences

- A wrong link can be taken back without rewriting history: who withdrew it, when and why are
  recorded, and the original link remains visible.
- A deployment verified only through misattributed evidence drops back to `unknown` until a
  person records a correction; nothing is inferred.
- A record withdrawn by mistake cannot be re-linked to the same deployment. That is deliberate;
  link it to the right deployment, or record the observation as a new check with URLs.
