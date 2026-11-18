import { sql, type Kysely } from 'kysely';

/**
 * Audit trail read access (M6, OPS-001). Until M6 the runtime could only append audit events.
 * The audit API now reads them, so the runtime gets SELECT. The row policy enforces the role in
 * the database as well as in the API: only owners, admins and auditors of the current tenant
 * see rows. Rows stay append-only.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
GRANT SELECT ON audit_events TO app_runtime;
CREATE POLICY audit_events_read ON audit_events FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND auth.membership_role(tenant_id) IN ('owner','admin','auditor'));

-- Hardening (M6 security review): clear the definer flag on every exit path.
CREATE OR REPLACE FUNCTION auth.record_webhook(p_connection uuid, p_delivery text, p_event text, p_sha text, p_summary jsonb,
                                               p_repo_full_name text, p_pr_number integer)
  RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid; v_company uuid; v_inserted integer;
BEGIN
  PERFORM set_config('app.definer', 'webhook', true);
  SELECT c.tenant_id, c.company_id INTO v_tenant, v_company FROM public.connections c WHERE c.id = p_connection AND c.status = 'active';
  IF v_tenant IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN false;
  END IF;
  INSERT INTO public.webhook_deliveries (tenant_id, company_id, connection_id, delivery_id, event, payload_sha256, summary)
  VALUES (v_tenant, v_company, p_connection, p_delivery, p_event, p_sha, p_summary)
  ON CONFLICT (tenant_id, connection_id, delivery_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 1 AND p_pr_number IS NOT NULL AND p_repo_full_name IS NOT NULL THEN
    UPDATE public.pull_requests pr SET needs_refresh = true
      FROM public.repositories r
     WHERE pr.repository_id = r.id AND pr.tenant_id = v_tenant AND r.connection_id = p_connection
       AND lower(r.owner_name || '/' || r.repo_name) = lower(p_repo_full_name) AND pr.number = p_pr_number;
  END IF;
  PERFORM set_config('app.definer', '', true);
  RETURN v_inserted = 1;
END $$;
`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
DROP POLICY audit_events_read ON audit_events;
REVOKE SELECT ON audit_events FROM app_runtime;
`.execute(db);
}
