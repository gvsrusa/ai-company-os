import { sql, type Kysely } from 'kysely';

/** Serialize limit edits with ledger reservations (ADR-0069). */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The API cannot write the ledger directly. Reuse the worker's month lock without
-- granting the API access to the other ledger functions or changing its table grants.
CREATE FUNCTION auth.lock_project_spend_month(p_company uuid, p_project uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF coalesce(auth.membership_role(auth.current_tenant_id()), '') NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'an active owner or admin is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The shared helper uses the current tenant and the composite project FK validates scope.
  PERFORM set_config('app.definer', 'model-spend', true);
  PERFORM auth.model_spend_lock_month(p_company, p_project,
    date_trunc('month', now() AT TIME ZONE 'UTC')::date);
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.lock_project_spend_month(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.lock_project_spend_month(uuid, uuid) TO app_runtime;
`.execute(db);
}
