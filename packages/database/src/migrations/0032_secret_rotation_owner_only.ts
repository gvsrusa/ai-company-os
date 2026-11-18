import { sql, type Kysely } from 'kysely';

/**
 * Secret store rotation is an operator action (ADR-0047, review fix).
 *
 * - The rotation definers of 0031 are no longer executable by app_runtime: rotation runs only in
 *   the operator CLI (`pnpm secrets:rotate`), connected as aicos_owner like migrations. The API
 *   and its management port cannot rotate, list or overwrite another tenant's wrapped keys.
 * - auth.secret_store_rewrap moves a secret exactly one master-key version forward
 *   (p_to = p_from + 1), so even the operator cannot jump a secret to an arbitrary version.
 * - auth.secret_store_pending(p_current) counts active secrets still wrapped with an older key,
 *   so the operator knows when the old key can be removed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
REVOKE ALL ON FUNCTION auth.secret_store_rewrap_batch(integer, uuid, integer) FROM PUBLIC, app_runtime;
REVOKE ALL ON FUNCTION auth.secret_store_rewrap(uuid, integer, integer, integer, bytea) FROM PUBLIC, app_runtime;

CREATE OR REPLACE FUNCTION auth.secret_store_rewrap(p_id uuid, p_version integer, p_from integer,
    p_to integer, p_data_key_ct bytea)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_done boolean;
BEGIN
  IF p_to IS NULL OR p_from IS NULL OR p_to <> p_from + 1 THEN
    RETURN false;
  END IF;
  PERFORM set_config('app.definer', 'secret-store-rotate', true);
  UPDATE public.tenant_secrets s SET data_key_ct = p_data_key_ct, key_version = p_to
   WHERE s.id = p_id AND s.version = p_version AND s.key_version = p_from AND s.status = 'active';
  v_done := FOUND;
  PERFORM set_config('app.definer', '', true);
  RETURN v_done;
END $$;
REVOKE ALL ON FUNCTION auth.secret_store_rewrap(uuid, integer, integer, integer, bytea) FROM PUBLIC, app_runtime;

CREATE FUNCTION auth.secret_store_pending(p_current integer)
  RETURNS bigint
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_n bigint;
BEGIN
  PERFORM set_config('app.definer', 'secret-store-rotate', true);
  SELECT count(*) INTO v_n FROM public.tenant_secrets s
   WHERE s.status = 'active' AND s.key_version < p_current;
  PERFORM set_config('app.definer', '', true);
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION auth.secret_store_pending(integer) FROM PUBLIC, app_runtime;
`.execute(db);
}
