/**
 * Audit trail read access (M6, OPS-001). Until M6 the runtime could only append audit events.
 * The audit API now reads them, so the runtime gets SELECT. The row policy enforces the role in
 * the database as well as in the API: only owners, admins and auditors of the current tenant
 * see rows. Rows stay append-only.
 */
DROP POLICY audit_events_read ON audit_events;
REVOKE SELECT ON audit_events FROM app_runtime;
