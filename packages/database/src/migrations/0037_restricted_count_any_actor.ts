import { sql, type Kysely } from 'kysely';

/**
 * Restricted-knowledge count for every actor that cannot see restricted items (ADR-0037
 * amendment). Restricted knowledge is readable only by owners and admins (ADR-0031), so a
 * reconciliation run by anyone else — the service principal or a person of another role —
 * cannot mark it stale. auth.restricted_api_spec_knowledge now reports that count (a number,
 * never content) to any active member who cannot read restricted items, and 0 to owners and
 * admins, whose runs mark those items themselves.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE OR REPLACE FUNCTION auth.restricted_api_spec_knowledge(p_interface uuid) RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v integer;
BEGIN
  IF NOT coalesce(auth.is_active_member(), false) THEN
    RETURN NULL;
  END IF;
  -- Owners and admins see restricted items (the knowledge_items row policy), so none is hidden.
  IF auth.current_user_kind() IS DISTINCT FROM 'service'
     AND auth.membership_role(auth.current_tenant_id()) IN ('owner','admin') THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.definer', 'restricted-count', true);
  SELECT count(*)::int INTO v FROM public.knowledge_items k
   WHERE k.tenant_id = auth.current_tenant_id() AND k.source_type = 'api_spec' AND k.status = 'current'
     AND k.classification = 'restricted'
     AND k.origin_interface_version_id IN (
       SELECT iv.id FROM public.interface_versions iv
        WHERE iv.tenant_id = auth.current_tenant_id() AND iv.interface_id = p_interface);
  PERFORM set_config('app.definer', '', true);
  RETURN v;
END $$;
`.execute(db);
}
