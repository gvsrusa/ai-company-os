# Incident: suspected cross-tenant data exposure

Severity: treat as SEV-1 until disproven (SEC-001, NFR-001).

1. **Contain.** Stop the API (`SIGTERM`; it drains and closes the pool). If exposure is via one
   route, block it at the proxy instead.
2. **Preserve evidence.** Take `scripts/backup.sh`. Copy API logs (pino JSON; `correlationId`
   on every line). Do not modify `audit_events` (append-only by trigger).
3. **Scope.** From the reported `X-Request-Id`/`correlationId`, query `audit_events` (as
   superuser) for the actor, tenant and resource. Compare with the tenant the actor belongs to.
4. **Reproduce in a test first.** Add a failing case to `tests/security/tenant-isolation.api.test.ts`
   or `tests/security/rls.sql.test.ts`, then fix. A fix without a regression test is not done.
5. **Verify.** `pnpm verify` green; security-owner review of the change (SAD §20.2).
6. **Notify** affected tenant owners per policy (to be defined before beta).
