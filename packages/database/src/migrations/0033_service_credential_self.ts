import { sql, type Kysely } from 'kysely';

/**
 * A deployed application reports its own builds and deployment outcomes (LIF-009, ADR-0038
 * decision 4 as amended). Two narrow definers over `service_credentials`, reusing the
 * `service-token` definer policy of 0007:
 *
 * - auth.service_credential(client_id, secret_sha256): the credential itself (no access grant),
 *   for the token exchange with audience `builds:<applicationId>`. Revoked credentials are not
 *   returned. Nothing but the credential's own identifiers leaves the function.
 * - auth.service_credential_active(credential_id): re-checked on every request a build token
 *   makes, so revoking a credential stops its tokens at once, not only at the next exchange.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE FUNCTION auth.service_credential(p_client_id text, p_secret_sha256 text)
  RETURNS TABLE (credential_id uuid, tenant_id uuid, application_id uuid, environment text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'service-token', true);
  RETURN QUERY
    SELECT c.id, c.tenant_id, c.application_id, c.environment
    FROM public.service_credentials c
    WHERE c.client_id = p_client_id AND c.secret_sha256 = p_secret_sha256 AND c.revoked_at IS NULL;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.service_credential(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.service_credential(text, text) TO app_runtime;

CREATE FUNCTION auth.service_credential_active(p_credential_id uuid)
  RETURNS TABLE (tenant_id uuid, application_id uuid, environment text, client_id text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'service-token', true);
  RETURN QUERY
    SELECT c.tenant_id, c.application_id, c.environment, c.client_id
    FROM public.service_credentials c
    WHERE c.id = p_credential_id AND c.revoked_at IS NULL;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.service_credential_active(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.service_credential_active(uuid) TO app_runtime;
`.execute(db);
}
